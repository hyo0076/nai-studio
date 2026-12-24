import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version || '0.3.0';
const releaseName = `NAI-Studio-v${version}`;
const releaseDir = path.join(root, 'release');
const stageDir = path.join(releaseDir, releaseName);
const zipPath = path.join(releaseDir, `${releaseName}.zip`);

if (!existsSync(path.join(root, 'dist', 'server', 'index.js')) || !existsSync(path.join(root, 'dist', 'web', 'index.html'))) {
  throw new Error('dist 빌드가 없습니다. 먼저 npm run build를 실행해 주세요.');
}

rmSync(stageDir, { recursive: true, force: true });
rmSync(zipPath, { force: true });
mkdirSync(stageDir, { recursive: true });

const topFiles = ['Nyoru-Studio.cmd', 'Stop-Nyoru-Studio.cmd', 'NAI-Studio.cmd', 'Stop-NAI-Studio.cmd', 'package.json', 'package-lock.json', 'README.md', 'index.html', 'tsconfig.json', 'tsconfig.server.json', 'vite.config.ts'];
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

const zip = new AdmZip();
zip.addLocalFolder(stageDir, releaseName);
zip.writeZip(zipPath);
rmSync(stageDir, { recursive: true, force: true });

const kb = (statSync(zipPath).size / 1024).toFixed(1);
console.log(`Release ZIP ready: ${zipPath} (${kb} KB)`);
