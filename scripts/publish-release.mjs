import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

// Load structured Korean release notes from compiled changelog if available
let notesFile = null;
try {
  const changelogMod = await import(pathToFileURL(path.join(root, 'dist', 'shared', 'changelog.js')).href);
  const entry = changelogMod.RELEASE_CHANGELOG?.find(e => e.version === pkg.version);
  if (entry) {
    const md = changelogMod.formatReleaseNotesMarkdown(entry);
    notesFile = path.join(os.tmpdir(), `nai-studio-notes-${pkg.version}.md`);
    writeFileSync(notesFile, md, 'utf8');
  }
} catch { /* fallback to --generate-notes */ }

// 2. Create or update GitHub Release and upload ZIP
let releaseExists = false;
try {
  execFileSync(ghBin, ['release', 'view', tag], { cwd: root, stdio: 'ignore' });
  releaseExists = true;
} catch { releaseExists = false; }

try {
  if (releaseExists) {
    run(ghBin, ['release', 'upload', tag, zipPath, '--clobber']);
    if (notesFile) run(ghBin, ['release', 'edit', tag, '--notes-file', notesFile]);
    console.log(`Updated existing GitHub Release ${tag} with ${path.basename(zipPath)}`);
  } else if (notesFile) {
    run(ghBin, ['release', 'create', tag, zipPath, '--title', `Nyoru Studio ${tag}`, '--notes-file', notesFile]);
    console.log(`Published new GitHub Release ${tag} with structured changelog!`);
  } else {
    run(ghBin, ['release', 'create', tag, zipPath, '--title', `Nyoru Studio ${tag}`, '--generate-notes']);
    console.log(`Published new GitHub Release ${tag}!`);
  }
} finally {
  if (notesFile) { try { unlinkSync(notesFile); } catch { /* ignore */ } }
}
