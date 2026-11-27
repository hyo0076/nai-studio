import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ghCandidates = ['gh', 'C:\\Program Files\\GitHub CLI\\gh.exe'];
const ghBin = ghCandidates.find(bin => {
  try { execFileSync(bin, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
});
if (!ghBin) throw new Error('GitHub CLI(gh)를 찾을 수 없습니다.');

const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });

// 1. Build & create clean ZIP
if (process.platform === 'win32') {
  run('cmd.exe', ['/d', '/s', '/c', 'npm run build']);
} else {
  run('npm', ['run', 'build']);
}
run(process.execPath, [path.join(root, 'scripts', 'package-release.mjs')]);

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const tag = `v${pkg.version}`;
const zipPath = path.join(root, 'release', `NAI-Studio-${tag}.zip`);
if (!existsSync(zipPath)) throw new Error(`배포 ZIP이 없습니다: ${zipPath}`);

// 2. Create or update GitHub Release and upload ZIP
let releaseExists = false;
try {
  execFileSync(ghBin, ['release', 'view', tag], { cwd: root, stdio: 'ignore' });
  releaseExists = true;
} catch { releaseExists = false; }

if (releaseExists) {
  run(ghBin, ['release', 'upload', tag, zipPath, '--clobber']);
  console.log(`Updated existing GitHub Release ${tag} with ${path.basename(zipPath)}`);
} else {
  run(ghBin, ['release', 'create', tag, zipPath, '--title', `NAI Studio ${tag}`, '--generate-notes']);
  console.log(`Published new GitHub Release ${tag}!`);
}
