import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import type { UpdateCheckResult } from '../shared/types.js';

let cached: { repo: string; at: number; result: UpdateCheckResult & { zipAssetUrl?: string | null } } | null = null;
const CACHE_TTL_MS = 15 * 60 * 1000;
const ALLOWED_PREFIXES = ['dist/', 'src/', 'scripts/', 'dictionaries/', 'presets/'];
const ALLOWED_FILES = new Set(['package.json', 'package-lock.json', 'README.md', 'index.html', 'NAI-Studio.cmd', 'Stop-NAI-Studio.cmd', 'Nyoru-Studio.cmd', 'Stop-Nyoru-Studio.cmd', 'tsconfig.json', 'tsconfig.server.json', 'vite.config.ts']);

export function normalizeGithubRepo(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const urlMatch = trimmed.match(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git|\/.*)?$/i);
  if (urlMatch) return urlMatch[1]!;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) return trimmed;
  return '';
}

function parseSemver(v: string): [number, number, number] | null {
  const m = v.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isNewerVersion(current: string, latest: string): boolean {
  const c = parseSemver(current), l = parseSemver(latest);
  if (!c || !l) return latest.trim().replace(/^v/i, '') !== current.trim().replace(/^v/i, '');
  for (let i = 0; i < 3; i++) {
    if (l[i]! > c[i]!) return true;
    if (l[i]! < c[i]!) return false;
  }
  return false;
}

export async function checkGithubUpdate(rootDir: string, configuredRepo?: string, force = false): Promise<UpdateCheckResult & { zipAssetUrl?: string | null }> {
  let currentVersion = '0.3.0';
  let pkgRepo = '';
  try {
    const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as { version?: string; repository?: string | { url?: string } };
    if (pkg.version) currentVersion = pkg.version;
    const rawRepo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
    pkgRepo = normalizeGithubRepo(rawRepo);
  } catch { /* fallback */ }

  const repo = normalizeGithubRepo(configuredRepo) || normalizeGithubRepo(process.env.NAI_STUDIO_GITHUB_REPO) || pkgRepo;
  if (!repo) {
    return { configured: false, repo: '', currentVersion, latestVersion: null, updateAvailable: false, releaseUrl: null, releaseNotes: null, publishedAt: null, zipAssetUrl: null };
  }
  if (!force && cached && cached.repo === repo && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.result;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': `NAI-Studio/${currentVersion}` },
        signal: controller.signal,
      });
      if (res.status === 404) {
        const empty = { configured: true, repo, currentVersion, latestVersion: null, updateAvailable: false, releaseUrl: `https://github.com/${repo}/releases`, releaseNotes: null, publishedAt: null, zipAssetUrl: null };
        cached = { repo, at: Date.now(), result: empty };
        return empty;
      }
      if (!res.ok) throw new Error(`GitHub 응답 오류 (${res.status})`);
      const data = await res.json() as { tag_name?: string; html_url?: string; body?: string; published_at?: string; assets?: Array<{ name?: string; browser_download_url?: string }> };
      const latestVersion = (data.tag_name ?? '').replace(/^v/i, '') || null;
      const updateAvailable = latestVersion ? isNewerVersion(currentVersion, latestVersion) : false;
      const zipAssets = (data.assets ?? []).filter(a => typeof a.name === 'string' && a.name.toLowerCase().endsWith('.zip') && typeof a.browser_download_url === 'string');
      const zipAsset = zipAssets.find(a => !a.name!.toLowerCase().includes('desktop')) ?? zipAssets[0];
      const result = {
        configured: true, repo, currentVersion, latestVersion, updateAvailable,
        releaseUrl: data.html_url ?? `https://github.com/${repo}/releases`,
        releaseNotes: typeof data.body === 'string' ? data.body.slice(0, 24000) : null,
        publishedAt: data.published_at ?? null,
        zipAssetUrl: zipAsset?.browser_download_url ?? null,
      };
      cached = { repo, at: Date.now(), result };
      return result;
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    return {
      configured: true, repo, currentVersion, latestVersion: null, updateAvailable: false,
      releaseUrl: `https://github.com/${repo}/releases`, releaseNotes: null, publishedAt: null, zipAssetUrl: null,
      error: error instanceof Error ? error.message : '업데이트 확인 실패',
    };
  }
}

export async function applyGithubUpdate(rootDir: string, configuredRepo?: string): Promise<{ updatedTo: string; filesWritten: number; releaseNotes: string | null; releaseUrl: string | null }> {
  const info = await checkGithubUpdate(rootDir, configuredRepo, true);
  if (!info.updateAvailable || !info.latestVersion) throw new Error('적용할 새 업데이트가 없습니다.');
  if (!info.zipAssetUrl) throw new Error('Release에 배포용 .zip 파일이 첨부되어 있지 않습니다. GitHub 페이지에서 직접 내려받아 주세요.');
  const parsed = new URL(info.zipAssetUrl);
  if (parsed.protocol !== 'https:' || !['github.com', 'objects.githubusercontent.com'].some(h => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`))) {
    throw new Error('신뢰할 수 없는 다운로드 주소입니다.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  let zipBuffer: Buffer;
  try {
    const res = await fetch(info.zipAssetUrl, { headers: { 'User-Agent': 'NAI-Studio-Updater' }, signal: controller.signal });
    if (!res.ok) throw new Error(`업데이트 파일 다운로드 실패 (${res.status})`);
    const ab = await res.arrayBuffer();
    if (ab.byteLength > 30 * 1024 * 1024) throw new Error('업데이트 파일 크기가 허용 범위를 초과했습니다.');
    zipBuffer = Buffer.from(ab);
  } finally {
    clearTimeout(timer);
  }

  const zip = new AdmZip(zipBuffer);
  const entries = zip.getEntries().filter(e => !e.isDirectory);
  if (!entries.length) throw new Error('업데이트 압축 파일이 비어 있습니다.');

  // Strip optional single top-level folder (e.g. "NAI-Studio-v0.3.1/dist/...")
  const normalized = entries.map(entry => {
    const raw = entry.entryName.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = raw.split('/');
    const rel = parts.length > 1 && !ALLOWED_FILES.has(parts[0]!) && !ALLOWED_PREFIXES.some(p => raw.startsWith(p))
      ? parts.slice(1).join('/')
      : raw;
    return { entry, rel };
  });

  let filesWritten = 0;
  for (const { entry, rel } of normalized) {
    if (!rel || rel.includes('..') || rel.startsWith('data/') || rel.startsWith('node_modules/')) continue;
    if (!ALLOWED_FILES.has(rel) && !ALLOWED_PREFIXES.some(prefix => rel.startsWith(prefix))) continue;
    const dest = path.resolve(rootDir, rel);
    if (!dest.startsWith(path.resolve(rootDir) + path.sep)) continue;
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, entry.getData());
    filesWritten++;
  }
  if (filesWritten === 0) throw new Error('적용 가능한 업데이트 파일을 찾지 못했습니다.');
  cached = null;
  return { updatedTo: info.latestVersion, filesWritten, releaseNotes: info.releaseNotes ?? null, releaseUrl: info.releaseUrl ?? null };
}
