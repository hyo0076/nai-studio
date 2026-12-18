import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configuration, probe, report, wait } from './launcher-common.mjs';

async function spawnDetached(command, args, options = {}) {
  const child = spawn(command, args, { detached: true, windowsHide: true, stdio: 'ignore', ...options });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
  return child;
}

async function openBrowser(url) {
  const command = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  try { await spawnDetached(command, args); }
  catch { console.log(`브라우저에서 직접 열어 주세요: ${url}`); }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('Nyoru Studio 실행: node scripts/launch.mjs [--no-open]\n--no-open: 브라우저를 열지 않고 서버만 준비합니다.');
    return;
  }
  if (args.some(arg => arg !== '--no-open')) throw new Error('지원하지 않는 옵션입니다. --help로 사용법을 확인해 주세요.');
  const config = configuration();
  const current = await probe(config.url);
  if (current === 'studio') {
    console.log(`실행 중인 Nyoru Studio를 사용합니다: ${config.url}`);
    if (!args.includes('--no-open')) await openBrowser(config.url);
    return;
  }
  if (current !== 'offline') throw new Error(`${config.port} 포트의 프로그램을 Nyoru Studio로 확인하지 못했습니다. 포트를 확인한 뒤 다시 실행해 주세요.`);
  const server = path.join(config.root, 'dist', 'server', 'index.js');
  if (!existsSync(server) || !existsSync(path.join(config.root, 'dist', 'web', 'index.html'))) {
    throw new Error('실행용 빌드가 없습니다. 이 폴더에서 npm install, npm run build를 차례대로 실행해 주세요.');
  }
  if (!existsSync(path.join(config.root, 'node_modules', 'express'))) {
    throw new Error('실행에 필요한 패키지가 없습니다. 이 폴더에서 npm install을 실행해 주세요.');
  }
  const logDir = path.join(config.dataDir, 'logs');
  mkdirSync(logDir, { recursive: true });
  const log = path.join(logDir, 'server.log');
  const descriptor = openSync(log, 'a');
  let child;
  try {
    writeSync(descriptor, `\n[${new Date().toISOString()}] Nyoru Studio launcher\n`);
    child = await spawnDetached(process.execPath, [server], {
      cwd: config.root,
      stdio: ['ignore', descriptor, descriptor],
      env: {
        ...process.env,
        NAI_STUDIO_PORT: String(config.port),
        NAI_STUDIO_DATA_DIR: config.dataDir,
        UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || String(Math.min(32, Math.max(8, os.availableParallelism?.() ?? os.cpus().length ?? 8))),
      },
    });
  } finally { closeSync(descriptor); }
  let exited = false;
  child.once('exit', () => { exited = true; });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const health = await probe(config.url);
    if (health === 'studio') {
      console.log(`Nyoru Studio가 준비되었습니다: ${config.url}`);
      console.log(`서버 기록: ${log}`);
      if (!args.includes('--no-open')) await openBrowser(config.url);
      return;
    }
    if (health === 'other') throw new Error(`시작 중 다른 프로그램이 ${config.port} 포트를 사용했습니다. 서버 기록을 확인해 주세요: ${log}`);
    if (exited) throw new Error(`서버가 시작 도중 종료되었습니다. 기록을 확인해 주세요: ${log}`);
    await wait(250);
  }
  throw new Error(`서버 시작을 확인하지 못했습니다. 기록을 확인해 주세요: ${log}`);
}

await main().catch(report);
