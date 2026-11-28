import { DatabaseSync } from 'node:sqlite';
import { randomUUID, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_SETTINGS, type Settings, type Account, type Project, type ProjectFolder, type Asset, type Job, type StylePreset, type GuideModule, type StudioState } from '../shared/types.js';
import { DEFAULT_GUIDE_MODULES } from './design-workflow.js';

type Table = 'projects' | 'folders' | 'assets' | 'jobs' | 'accounts' | 'styles' | 'modules';
type StoredAccount = Account & { encryptedToken: string };
const tables: Table[] = ['projects', 'folders', 'assets', 'jobs', 'accounts', 'styles', 'modules'];
export const id = () => randomUUID();
export const now = () => new Date().toISOString();

function masterKey(dir: string): Buffer {
  const windows = process.platform === 'win32';
  const filename = path.join(dir, windows ? 'vault.dpapi' : 'vault.key');
  function dpapi(value: Buffer, operation: 'Protect' | 'Unprotect') {
    const script = `Add-Type -AssemblyName System.Security; $v=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $r=[Security.Cryptography.ProtectedData]::${operation}($v,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($r))`;
    return Buffer.from(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input: value.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim(), 'base64');
  }
  if (existsSync(filename)) { const data = readFileSync(filename); return windows ? dpapi(data, 'Unprotect') : data; }
  const key = randomBytes(32); writeFileSync(filename, windows ? dpapi(key, 'Protect') : key, { mode: 0o600, flag: 'wx' }); return key;
}

export class Store {
  readonly db: DatabaseSync;
  readonly assetsDir: string;
  readonly exportsDir: string;
  readonly importsDir: string;
  stateVersion = 1;
  private cachedStateJson: string | null = null;
  private readonly key: Buffer;
  constructor(readonly dataDir: string, key?: Buffer) {
    mkdirSync(dataDir, { recursive: true });
    this.assetsDir = path.join(dataDir, 'assets'); this.exportsDir = path.join(dataDir, 'exports'); this.importsDir = path.join(dataDir, 'imports');
    for (const dir of [this.assetsDir, this.exportsDir, this.importsDir]) mkdirSync(dir, { recursive: true });
    this.key = key ?? masterKey(dataDir);
    this.db = new DatabaseSync(path.join(dataDir, 'studio.sqlite'));
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    for (const t of tables) this.db.exec(`CREATE TABLE IF NOT EXISTS ${t} (id TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    if (!this.meta('settings')) this.setMeta('settings', DEFAULT_SETTINGS);
    if (this.meta('paused') === undefined) this.setMeta('paused', true);
    for (const def of DEFAULT_GUIDE_MODULES) {
      if (!this.get<GuideModule>('modules', def.id)) {
        const ts = now();
        this.put<GuideModule>('modules', { ...def, createdAt: ts, updatedAt: ts });
      }
    }
    for (const j of this.list<Job>('jobs')) if (j.status === 'running') this.put('jobs', { ...j, status: 'uncertain', error: '앱이 종료되어 생성 결과를 확인하지 못했습니다. 확인 후 직접 재시도하세요.' });
    this.setMeta('paused', true);
  }
  meta<T = unknown>(key: string): T | undefined { const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined; return row ? JSON.parse(row.value) as T : undefined; }
  private bumpVersion() { this.stateVersion++; this.cachedStateJson = null; }
  setMeta(key: string, value: unknown) { this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)); this.bumpVersion(); }
  list<T>(table: Table): T[] { return (this.db.prepare(`SELECT value FROM ${table} ORDER BY rowid`).all() as { value: string }[]).map(r => JSON.parse(r.value) as T); }
  get<T>(table: Table, key: string): T | undefined { const row = this.db.prepare(`SELECT value FROM ${table} WHERE id=?`).get(key) as { value: string } | undefined; return row ? JSON.parse(row.value) as T : undefined; }
  put<T extends { id: string }>(table: Table, value: T) { this.db.prepare(`INSERT INTO ${table}(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value`).run(value.id, JSON.stringify(value)); this.bumpVersion(); return value; }
  remove(table: Table, key: string) { this.db.prepare(`DELETE FROM ${table} WHERE id=?`).run(key); this.bumpVersion(); }
  transaction<T>(fn: () => T): T { this.db.exec('BEGIN IMMEDIATE'); try { const v = fn(); this.db.exec('COMMIT'); return v; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  get settings(): Settings { return { ...DEFAULT_SETTINGS, ...this.meta<Settings>('settings') }; }
  get paused() { return this.meta<boolean>('paused') ?? true; }
  set paused(value: boolean) { this.setMeta('paused', value); }
  encrypt(value: string) { const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', this.key, iv); const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64'); }
  decrypt(value: string) { const b = Buffer.from(value, 'base64'); const cipher = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12)); cipher.setAuthTag(b.subarray(12, 28)); return Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]).toString('utf8'); }
  addAccount(name: string, token: string): Account {
    if (this.list<StoredAccount>('accounts').some(a => this.decrypt(a.encryptedToken) === token)) throw new Error('이미 등록된 API 토큰입니다.');
    const account: StoredAccount = { id: id(), name, tokenHint: `••••${token.slice(-4)}`, enabled: true, priority: this.list('accounts').length, active: null, tier: null, quota: null, unavailable: false, anlas: null, status: 'unchecked', encryptedToken: this.encrypt(token) };
    this.put('accounts', account); if (!this.meta('activeAccountId')) this.setMeta('activeAccountId', account.id); const { encryptedToken: _, ...safe } = account; return safe;
  }
  token(accountId: string) { const a = this.get<StoredAccount>('accounts', accountId); if (!a) throw new Error('계정을 찾을 수 없습니다.'); return this.decrypt(a.encryptedToken); }
  updateAccount(accountId: string, patch: Partial<Account>) { const old = this.get<StoredAccount>('accounts', accountId); if (!old) throw new Error('계정을 찾을 수 없습니다.'); this.put('accounts', { ...old, ...patch, id: old.id, encryptedToken: old.encryptedToken }); }
  accounts(): Account[] { return this.list<StoredAccount>('accounts').map(({ encryptedToken: _, ...a }) => a); }
  state(): StudioState { return { settings: this.settings, projects: this.list<Project>('projects'), folders: this.list<ProjectFolder>('folders'), assets: this.list<Asset>('assets'), jobs: this.list<Job>('jobs'), accounts: this.accounts(), styles: this.list<StylePreset>('styles').map(({ raw: _, ...s }) => s), modules: this.list<GuideModule>('modules'), paused: this.paused, activeAccountId: this.meta<string>('activeAccountId') ?? null }; }
  serializedState(): string { if (!this.cachedStateJson) this.cachedStateJson = JSON.stringify(this.state()); return this.cachedStateJson; }
  close() { this.db.close(); }
}
