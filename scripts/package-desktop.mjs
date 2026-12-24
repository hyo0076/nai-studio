import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version || '0.3.0';
const folderName = `Nyoru-Studio-Desktop-v${version}-win-x64`;
const releaseDir = path.join(root, 'release');
const stageDir = path.join(releaseDir, folderName);
const zipPath = path.join(releaseDir, `${folderName}.zip`);

const tauriExe = path.join(root, 'src-tauri', 'target', 'release', 'Nyoru-Studio.exe');
if (!existsSync(tauriExe)) {
  throw new Error(`Tauri 실행 파일이 없습니다: ${tauriExe}\n먼저 cargo build --release --manifest-path src-tauri/Cargo.toml 을 실행해 주세요.`);
}
if (!existsSync(path.join(root, 'dist', 'server', 'index.js')) || !existsSync(path.join(root, 'dist', 'web', 'index.html'))) {
  throw new Error('dist 빌드가 없습니다. 먼저 npm run build를 실행해 주세요.');
}
if (process.platform !== 'win32') {
  throw new Error('Windows x64 포터블 패키징은 Windows 환경(또는 GitHub Actions windows-latest)에서 실행해 주세요.');
}

rmSync(stageDir, { recursive: true, force: true });
rmSync(zipPath, { force: true });
mkdirSync(stageDir, { recursive: true });

// 1. Copy Tauri native executable
cpSync(tauriExe, path.join(stageDir, 'Nyoru-Studio.exe'));

// 2. Bundle portable Node 24 runtime (single self-contained node.exe)
const runtimeNodeDir = path.join(stageDir, 'runtime', 'node');
mkdirSync(runtimeNodeDir, { recursive: true });
cpSync(process.execPath, path.join(runtimeNodeDir, 'node.exe'));

// 3. Copy studio app files (100% compatible with legacy .cmd launcher & in-app auto-updater)
const topFiles = [
  'Nyoru-Studio.cmd',
  'Stop-Nyoru-Studio.cmd',
  'NAI-Studio.cmd',
  'Stop-NAI-Studio.cmd',
  'package.json',
  'package-lock.json',
  'README.md',
  'index.html',
  'tsconfig.json',
  'tsconfig.server.json',
  'vite.config.ts',
];
for (const file of topFiles) {
  const srcFile = path.join(root, file);
  if (!existsSync(srcFile)) continue;
  const destFile = path.join(stageDir, file);
  if (/\.cmd$/i.test(file)) {
    const normalized = readFileSync(srcFile, 'utf8').replace(/^\uFEFF/, '').replace(/\r?\n/g, '\r\n');
    writeFileSync(destFile, normalized, 'utf8');
  } else {
    cpSync(srcFile, destFile);
  }
}
cpSync(path.join(root, 'dist'), path.join(stageDir, 'dist'), { recursive: true });
cpSync(path.join(root, 'src'), path.join(stageDir, 'src'), { recursive: true });
if (existsSync(path.join(root, 'dictionaries'))) {
  cpSync(path.join(root, 'dictionaries'), path.join(stageDir, 'dictionaries'), { recursive: true });
}
if (existsSync(path.join(root, 'presets'))) {
  cpSync(path.join(root, 'presets'), path.join(stageDir, 'presets'), { recursive: true });
}

mkdirSync(path.join(stageDir, 'scripts'), { recursive: true });
for (const script of ['launch.mjs', 'stop.mjs', 'launcher-common.mjs', 'package-release.mjs', 'publish-release.mjs']) {
  const srcPath = path.join(root, 'scripts', script);
  if (existsSync(srcPath)) cpSync(srcPath, path.join(stageDir, 'scripts', script));
}

// 4. Install production dependencies inside staging folder so first launch needs zero npm install / internet
console.log('Installing production node_modules into portable package...');
execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm ci --omit=dev --no-audit --no-fund'], {
  cwd: stageDir,
  stdio: 'inherit',
});

// 5. Create compressed portable ZIP using built-in Windows tar.exe
console.log('Compressing portable desktop ZIP...');
execFileSync('tar.exe', ['-a', '-c', '-f', zipPath, '-C', releaseDir, folderName], {
  cwd: root,
  stdio: 'inherit',
});

rmSync(stageDir, { recursive: true, force: true });

const mb = (statSync(zipPath).size / (1024 * 1024)).toFixed(2);
console.log(`Portable Desktop ZIP ready: ${zipPath} (${mb} MB)`);
