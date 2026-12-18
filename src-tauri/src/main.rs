#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent};
use url::Url;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct ManagedServer {
    child: Arc<Mutex<Option<Child>>>,
}

impl ManagedServer {
    fn kill(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut proc) = guard.take() {
                let _ = proc.kill();
                let _ = proc.wait();
            }
        }
    }
}

fn studio_port() -> u16 {
    std::env::var("NAI_STUDIO_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(3210)
}

fn resolve_app_root() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent().map(Path::to_path_buf);
        for _ in 0..5 {
            if let Some(dir) = cur {
                candidates.push(dir.clone());
                cur = dir.parent().map(Path::to_path_buf);
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd);
    }
    for dir in candidates {
        if dir.join("dist").join("server").join("index.js").is_file() {
            return Some(dir);
        }
    }
    None
}

fn resolve_node_binary(app_root: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let bundled = app_root.join("runtime").join("node").join("node.exe");
        if bundled.is_file() {
            return bundled;
        }
        PathBuf::from("node.exe")
    }
    #[cfg(not(target_os = "windows"))]
    {
        let bundled = app_root.join("runtime").join("node").join("bin").join("node");
        if bundled.is_file() {
            return bundled;
        }
        PathBuf::from("node")
    }
}

fn is_server_healthy(port: u16) -> bool {
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(350)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let req = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = String::new();
    if stream.read_to_string(&mut buf).is_err() {
        return false;
    }
    buf.contains("\"ok\":true")
}

fn open_in_os(target: &str) {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "start", "", target])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(target).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(target).spawn();
    }
}

fn js_string_literal(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('"');
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push(' '),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn show_boot_error(app: &AppHandle, message: &str) {
    if let Some(win) = app.get_webview_window("main") {
        let js = format!(
            "window.__setBootError && window.__setBootError({});",
            js_string_literal(message)
        );
        let _ = win.eval(&js);
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn boot_and_connect(app: AppHandle, child_slot: Arc<Mutex<Option<Child>>>, port: u16) {
    let studio_url = format!("http://127.0.0.1:{port}");

    // 1. If a studio server is already running (e.g., via NAI-Studio.cmd), attach directly without killing it on exit
    if !is_server_healthy(port) {
        let Some(app_root) = resolve_app_root() else {
            show_boot_error(
                &app,
                "dist/server/index.js 파일을 찾을 수 없습니다.\n포터블 ZIP 압축을 통째로 푼 폴더 안에서 Nyoru-Studio.exe를 실행해 주세요.",
            );
            return;
        };

        let server_entry = app_root.join("dist").join("server").join("index.js");
        let node_bin = resolve_node_binary(&app_root);
        let data_dir = std::env::var("NAI_STUDIO_DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| app_root.join("data"));

        let mut cmd = Command::new(&node_bin);
        let uv_threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(8, 32))
            .unwrap_or(16)
            .to_string();
        cmd.arg(&server_entry)
            .current_dir(&app_root)
            .env("NAI_STUDIO_PORT", port.to_string())
            .env("NAI_STUDIO_DATA_DIR", &data_dir)
            .env(
                "UV_THREADPOOL_SIZE",
                std::env::var("UV_THREADPOOL_SIZE").unwrap_or(uv_threads),
            )
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);

        match cmd.spawn() {
            Ok(child) => {
                if let Ok(mut guard) = child_slot.lock() {
                    *guard = Some(child);
                }
            }
            Err(err) => {
                show_boot_error(
                    &app,
                    &format!(
                        "Node 런타임({}) 실행 실패: {}\n\n포터블 ZIP의 runtime/node 폴더가 함께 있는지 확인하거나 Node.js 24 이상을 설치해 주세요.",
                        node_bin.display(),
                        err
                    ),
                );
                return;
            }
        }

        let deadline = Instant::now() + Duration::from_secs(25);
        while Instant::now() < deadline {
            if is_server_healthy(port) {
                break;
            }
            // Check if the child exited prematurely
            let exited_msg = if let Ok(mut guard) = child_slot.lock() {
                if let Some(proc) = guard.as_mut() {
                    match proc.try_wait() {
                        Ok(Some(status)) => {
                            let mut err_text = String::new();
                            if let Some(mut stderr) = proc.stderr.take() {
                                let _ = stderr.read_to_string(&mut err_text);
                            }
                            *guard = None;
                            Some(format!(
                                "서버가 예기치 않게 종료되었습니다 ({}).\n{}",
                                status,
                                err_text.trim()
                            ))
                        }
                        _ => None,
                    }
                } else {
                    None
                }
            } else {
                None
            };

            if let Some(msg) = exited_msg {
                // Another instance may have raced and become healthy right as this child saw server.lock
                if is_server_healthy(port) {
                    break;
                }
                show_boot_error(&app, &msg);
                return;
            }

            std::thread::sleep(Duration::from_millis(150));
        }

        if !is_server_healthy(port) {
            show_boot_error(
                &app,
                "로컬 스튜디오 서버 응답 대기 시간(25초)이 초과되었습니다.\n포트(3210) 충돌 또는 방화벽 설정을 확인해 주세요.",
            );
            return;
        }
    }

    if let Some(win) = app.get_webview_window("main") {
        if let Ok(parsed) = Url::parse(&studio_url) {
            let _ = win.navigate(parsed);
        }
    }
}

fn main() {
    let port = studio_port();
    let child_slot: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));
    let managed = ManagedServer {
        child: Arc::clone(&child_slot),
    };

    let app_result = tauri::Builder::default()
        .manage(managed)
        .setup(move |app| {
            let open_item = MenuItem::with_id(app, "open", "Nyoru Studio 열기", true, None::<&str>)?;
            let hide_item = MenuItem::with_id(app, "hide", "트레이로 숨기기 (백그라운드 유지)", true, None::<&str>)?;
            let browser_item = MenuItem::with_id(app, "browser", "기본 브라우저로 열기", true, None::<&str>)?;
            let data_item = MenuItem::with_id(app, "data_dir", "데이터 폴더 열기 (data)", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "완전 종료", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&open_item, &hide_item, &browser_item, &data_item, &sep, &quit_item],
            )?;

            let mut tray_builder = TrayIconBuilder::new()
                .tooltip("Nyoru Studio")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "open" => show_main_window(app),
                    "hide" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.hide();
                        }
                    }
                    "browser" => {
                        open_in_os(&format!("http://127.0.0.1:{port}"));
                    }
                    "data_dir" => {
                        if let Some(root) = resolve_app_root() {
                            let data_dir = root.join("data");
                            let _ = std::fs::create_dir_all(&data_dir);
                            open_in_os(&data_dir.to_string_lossy());
                        }
                    }
                    "quit" => {
                        app.state::<ManagedServer>().kill();
                        app.exit(0);
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _tray = tray_builder.build(app)?;

            let handle = app.handle().clone();
            let slot = Arc::clone(&child_slot);
            std::thread::spawn(move || boot_and_connect(handle, slot, port));

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Nyoru Studio desktop app");

    app_result.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            app_handle.state::<ManagedServer>().kill();
        }
    });
}
