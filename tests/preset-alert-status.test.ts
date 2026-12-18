import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp, runAutomation } from '../src/server/index.js';

test('AI and MCP tools inspect completed, uncreated, and alert (unseen) preset statuses synchronized via /api/seen-assets', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-preset-alerts-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const png = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 240, g: 160, b: 200, alpha: 1 } } }).png().toBuffer();

    const proj = studio.createProject({ name: '알림테스트', includeDefaultPresets: true });
    const neutral = proj.presets.find(p => p.key === 'neutral')!;
    const happy = proj.presets.find(p => p.key === 'happy')!;

    // 1. Save 1st image and mark it as already seen via /api/seen-assets
    const seenAsset = await studio.saveAsset(proj.id, neutral.id, png, 'generated', 'neutral.png', true);
    const sync1 = await fetch(`${baseUrl}/api/seen-assets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ assetIds: [seenAsset.id], replace: true }),
    });
    assert.equal(sync1.status, 200);

    // 2. Generate a new image on 'happy' -> NOT yet in seenAssetIds, so it becomes an active alert!
    const unseenAsset = await studio.saveAsset(proj.id, happy.id, png, 'generated', 'happy.png', true);

    // 3. list_characters exposes completed / uncreated / alert counts & alertPresetKeys
    const list = await runAutomation(studio, 'list_characters', {}) as Array<{
      id: string;
      completedPresetCount: number;
      uncreatedPresetCount: number;
      alertPresetCount: number;
      alertPresetKeys?: string[];
    }>;
    assert.equal(list.length, 1);
    assert.equal(list[0]!.completedPresetCount, 2);
    assert.equal(list[0]!.uncreatedPresetCount, proj.presets.length - 2);
    assert.equal(list[0]!.alertPresetCount, 1);
    assert.deepEqual(list[0]!.alertPresetKeys, ['happy']);

    // 4. read_character exposes per-preset assetStatus & hasAlert + presetStatusSummary
    const read = await runAutomation(studio, 'read_character', { projectId: proj.id }) as {
      presetStatusSummary: { completed: number; uncreated: number; alert: number; alertKeys: string[]; completedKeys: string[]; uncreatedKeys: string[] };
      presets: Array<{ key: string; assetStatus: string; hasAlert: boolean; hasImage: boolean }>;
    };
    assert.equal(read.presetStatusSummary.completed, 2);
    assert.equal(read.presetStatusSummary.alert, 1);
    assert.deepEqual(read.presetStatusSummary.alertKeys, ['happy']);
    assert.equal(read.presets.find(p => p.key === 'neutral')?.assetStatus, 'completed');
    assert.equal(read.presets.find(p => p.key === 'neutral')?.hasAlert, false);
    assert.equal(read.presets.find(p => p.key === 'happy')?.assetStatus, 'completed');
    assert.equal(read.presets.find(p => p.key === 'happy')?.hasAlert, true);
    assert.equal(read.presets.find(p => p.key === 'sad')?.assetStatus, 'uncreated');
    assert.equal(read.presets.find(p => p.key === 'sad')?.hasAlert, false);

    // 5. get_design_brief also includes presetStatusSummary & requiredPresets[].hasAlert
    const brief = await runAutomation(studio, 'get_design_brief', { projectId: proj.id }) as {
      presetStatusSummary: { alertKeys: string[] };
      requiredPresets: Array<{ key: string; assetStatus: string; hasAlert: boolean }>;
    };
    assert.deepEqual(brief.presetStatusSummary.alertKeys, ['happy']);
    assert.equal(brief.requiredPresets.find(p => p.key === 'happy')?.hasAlert, true);
    assert.equal(brief.requiredPresets.find(p => p.key === 'sad')?.assetStatus, 'uncreated');

    // 6. Marking 'happy' seen clears its alert immediately across API & AI tools
    const sync2 = await fetch(`${baseUrl}/api/seen-assets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ assetIds: [unseenAsset.id] }),
    });
    assert.equal(sync2.status, 200);
    const readAfter = await runAutomation(studio, 'read_character', { projectId: proj.id }) as {
      presetStatusSummary: { alert: number; alertKeys: string[] };
      presets: Array<{ key: string; hasAlert: boolean }>;
    };
    assert.equal(readAfter.presetStatusSummary.alert, 0);
    assert.deepEqual(readAfter.presetStatusSummary.alertKeys, []);
    assert.equal(readAfter.presets.find(p => p.key === 'happy')?.hasAlert, false);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
