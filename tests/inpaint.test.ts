import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { DEFAULT_SETTINGS, type Asset, type InpaintMask, type Settings } from '../src/shared/types.js';
import { buildPayload, type GenerationInpaint } from '../src/server/novelai.js';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp } from '../src/server/index.js';
import { cleanupStudioStorage, inspectStudioStorage } from '../src/server/storage-cleanup.js';
import { designSourceFingerprint, promptContextFingerprint } from '../src/server/design.js';

async function makeRgbaImage(width: number, height: number, alpha = 1) {
  return sharp({ create: { width, height, channels: 4, background: { r: 120, g: 160, b: 220, alpha } } }).png().toBuffer();
}

async function makeLeftHalfMask(width: number, height: number) {
  const halfW = Math.floor(width / 2);
  const whiteRect = await sharp({ create: { width: halfW, height, channels: 3, background: { r: 255, g: 255, b: 255 } } }).png().toBuffer();
  return sharp({ create: { width, height, channels: 3, background: { r: 0, g: 0, b: 0 } } })
    .composite([{ input: whiteRect, left: 0, top: 0 }])
    .png()
    .toBuffer();
}

async function makeBlankMask(width: number, height: number) {
  return sharp({ create: { width, height, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png().toBuffer();
}

test('buildPayload builds valid V4.5, V5 Full Transparent, and V5 Curated infill payloads and rejects empty masks', async () => {
  const baseTransparent = await makeRgbaImage(512, 512, 0.5);
  const maskBuf = await makeLeftHalfMask(512, 512);
  const refBuf = await makeRgbaImage(512, 512, 1);

  // 1. V4.5 Full Inpaint (supports references + infill)
  const v45Settings: Settings = { ...DEFAULT_SETTINGS, model: 'v4.5-full', width: 512, height: 512, steps: 28, allowAnlas: true };
  const v45Payload = await buildPayload({
    settings: v45Settings,
    prompt: '1girl, happy, peace sign',
    negativePrompt: 'lowres',
    seed: 12345,
    references: [{ data: refBuf, strength: 0.8, fidelity: 0.8, mode: 'character' }],
    inpaint: { image: baseTransparent, mask: maskBuf, strength: 0.7, addOriginalImage: true },
  });
  assert.equal(v45Payload.action, 'infill');
  assert.equal(v45Payload.model, 'nai-diffusion-4-5-full-inpainting');
  assert.equal(v45Payload.parameters.params_version, 3);
  assert.equal(v45Payload.parameters.add_original_image, true);
  assert.equal(v45Payload.parameters.inpaintImg2ImgStrength, 0.7);
  assert.equal((v45Payload.parameters.img2img as { strength: number }).strength, 0.7);
  assert.equal((v45Payload.parameters.director_reference_images as string[]).length, 1);

  // 2. V5 Full Inpaint + Transparent background (preserves alpha, excludes references, 0 Anlas!)
  const v5TransSettings: Settings = { ...DEFAULT_SETTINGS, model: 'v5-full', background: 'transparent', width: 512, height: 512, steps: 28, allowAnlas: false };
  const v5Payload = await buildPayload({
    settings: v5TransSettings,
    prompt: '1girl, smiling',
    negativePrompt: 'lowres',
    seed: 999,
    references: [{ data: refBuf, strength: 1.0, fidelity: 1.0, mode: 'character' }],
    inpaint: { image: baseTransparent, mask: maskBuf, strength: 0.65, addOriginalImage: true },
  });
  assert.equal(v5Payload.action, 'infill');
  assert.equal(v5Payload.model, 'nai-diffusion-5-full-inpainting');
  assert.equal(v5Payload.parameters.params_version, 4);
  assert.equal(v5Payload.parameters.tag_hint_transparent_background, true);
  assert.equal(v5Payload.parameters.add_original_image, true);
  assert.equal(v5Payload.parameters.director_reference_images, undefined, 'V5 inpaint must exclude references');
  assert.equal(v5Payload.use_new_shared_trial, true);
  const sentImageMeta = await sharp(Buffer.from(v5Payload.parameters.image as string, 'base64')).metadata();
  assert.equal(sentImageMeta.hasAlpha, true, 'V5 transparent inpaint must preserve alpha channel');

  // 3. V5 Curated + Transparent background inpaint must fail with clear guidance
  const v5CurTrans: Settings = { ...DEFAULT_SETTINGS, model: 'v5-curated', background: 'transparent', width: 512, height: 512, steps: 28 };
  await assert.rejects(
    () => buildPayload({
      settings: v5CurTrans,
      prompt: '1girl',
      negativePrompt: '',
      seed: 1,
      references: [],
      inpaint: { image: baseTransparent, mask: maskBuf, strength: 0.7, addOriginalImage: true },
    }),
    /V5 Full/,
  );

  // 4. Empty all-black mask must fail
  const blankMask = await makeBlankMask(512, 512);
  await assert.rejects(
    () => buildPayload({
      settings: v45Settings,
      prompt: '1girl',
      negativePrompt: '',
      seed: 1,
      references: [],
      inpaint: { image: baseTransparent, mask: blankMask, strength: 0.7, addOriginalImage: true },
    }),
    /수정할 영역/,
  );
});

test('Shared mask library supports Scenario 1 (shared base+mask batch), Scenario 2 (per-preset image+mask), persistence after gen, storage protection, and AI plan preservation', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nai-inpaint-e2e-'));
  const store = new Store(dir);
  const resultPng = await makeRgbaImage(512, 512, 1);
  const receivedInpaints: Array<{ prompt: string; inpaint?: GenerationInpaint }> = [];
  const studio = new Studio(store, {
    subscription: async () => ({ active: true, tier: 3, quota: 100, unavailable: false, anlas: 1000 }),
    generate: async ({ prompt, inpaint }) => {
      receivedInpaints.push({ prompt, inpaint });
      return { buffer: resultPng, mime: 'image/png' };
    },
  });
  const app = createApp(studio, { automationToken: 'test-token' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    store.addAccount('Opus', 'pst-test-token-12345678');
    studio.saveSettings({ delayMs: 1000, model: 'v5-full', width: 512, height: 512, steps: 20 });

    // Create 2 characters in different folders to verify cross-folder shared mask reuse
    const folder1 = studio.createFolder({ name: '작품 A' });
    const folder2 = studio.createFolder({ name: '작품 B' });
    const char1 = studio.createProject({ name: '투샷팩', folderId: folder1.id, characterTags: '2girls, v sign', includeDefaultPresets: false });
    const p1 = studio.addPreset(char1.id, { key: 'smile', label: '미소', prompt: 'smile' });
    const p2 = studio.addPreset(char1.id, { key: 'wink', label: '윙크', prompt: 'wink' });

    const char2 = studio.createProject({ name: '다른캐릭터', folderId: folder2.id, characterTags: '1girl, red hair', includeDefaultPresets: false });
    const c2p1 = studio.addPreset(char2.id, { key: 'happy', label: '기쁨', prompt: 'happy' });

    // Upload shared A+B base image (unattached imported asset)
    const abBase = await studio.saveAsset(char1.id, null, await makeRgbaImage(512, 512, 1), 'imported', 'ab_base.png', false);
    // Give char2 preset its own distinct image (Scenario 2)
    const char2OwnImg = await studio.saveAsset(char2.id, c2p1.id, await makeRgbaImage(512, 512, 1), 'generated', 'char2_own.png', true);

    // Save shared mask via HTTP
    const maskBuf = await makeLeftHalfMask(512, 512);
    const maskRes = await fetch(`${baseUrl}/api/masks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ name: '왼쪽A_마스크', pngBase64: `data:image/png;base64,${maskBuf.toString('base64')}`, previewAssetId: abBase.id }),
    });
    assert.equal(maskRes.status, 201);
    const mask = await maskRes.json() as InpaintMask;
    assert.equal(mask.name, '왼쪽A_마스크');
    assert.equal(mask.width, 512);
    const maskServed = await fetch(`${baseUrl}${mask.url}`);
    assert.equal(maskServed.status, 200);

    // Scenario 1: Batch apply shared base + mask to char1's 2 empty presets
    const batch1Res = await fetch(`${baseUrl}/api/projects/${char1.id}/inpaint/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({
        presetIds: [p1.id, p2.id],
        enabled: true,
        sourceMode: 'asset',
        sourceAssetId: abBase.id,
        maskId: mask.id,
        strength: 0.75,
        preserveOutside: true,
      }),
    });
    assert.equal(batch1Res.status, 200);

    // Storage cleanup MUST protect abBase even though it isn't a preset's resultAssetId
    const storageBefore = inspectStudioStorage(studio);
    assert.equal(storageBefore.orphanAssets.count, 0);
    cleanupStudioStorage(studio, ['history', 'orphans']);
    assert.ok(store.get<Asset>('assets', abBase.id), 'Shared inpaint base image must survive storage cleanup');

    // Enqueue empty presets (force: false) -> both run inpainting from abBase + mask
    const enq1 = studio.enqueue({ projectIds: [char1.id] });
    assert.equal(enq1.queued, 2);
    studio.resume();
    await studio.tick();
    studio.resume();
    await studio.tick();
    studio.pause();

    assert.equal(receivedInpaints.length, 2);
    assert.ok(receivedInpaints[0]!.inpaint, 'Job 1 must send inpaint payload');
    assert.equal(receivedInpaints[0]!.inpaint!.strength, 0.75);
    assert.equal(receivedInpaints[0]!.inpaint!.addOriginalImage, true);

    // Mask MUST remain enabled after generation finishes!
    const char1AfterGen = studio.project(char1.id);
    assert.equal(char1AfterGen.presets[0]!.inpaint?.enabled, true);
    assert.equal(char1AfterGen.presets[0]!.inpaint?.maskId, mask.id);
    assert.equal(char1AfterGen.presets[0]!.inpaint?.sourceAssetId, abBase.id);

    // Scenario 2: Reuse the EXACT SAME shared mask on char2 in folder2 with sourceMode='preset'
    const batch2Res = await fetch(`${baseUrl}/api/projects/${char2.id}/inpaint/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({
        presetIds: [c2p1.id],
        enabled: true,
        sourceMode: 'preset',
        maskId: mask.id,
        strength: 0.6,
        preserveOutside: true,
      }),
    });
    assert.equal(batch2Res.status, 200);
    studio.enqueue({ projectIds: [char2.id], presetIds: [c2p1.id], force: true });
    studio.resume();
    await studio.tick();
    studio.pause();
    assert.equal(receivedInpaints.length, 3);
    assert.ok(receivedInpaints[2]!.inpaint, 'Scenario 2 job must send inpaint payload');
    assert.equal(receivedInpaints[2]!.inpaint!.strength, 0.6);
    assert.ok(char2OwnImg.id);

    // AI design brief exposes availableMasks & preset inpaint status, and saveAgentPlan preserves existing mask when omitted
    const brief = await (await fetch(`${baseUrl}/api/projects/${char1.id}/design-brief`)).json() as {
      availableMasks?: Array<{ id: string; name: string }>;
      requiredPresets: Array<{ key: string; inpaint?: { enabled: boolean; maskName: string | null } }>;
    };
    assert.equal(brief.availableMasks?.[0]?.id, mask.id);
    assert.equal(brief.requiredPresets[0]?.inpaint?.enabled, true);
    assert.equal(brief.requiredPresets[0]?.inpaint?.maskName, '왼쪽A_마스크');

    const latestC1 = studio.project(char1.id);
    const settingsC1 = studio.resolveProjectSettings(latestC1);
    studio.saveAgentPlan({
      projectId: latestC1.id,
      sourceRevision: latestC1.revision,
      sourceFingerprint: designSourceFingerprint(latestC1),
      targetModel: settingsC1.model,
      promptContextFingerprint: promptContextFingerprint(settingsC1),
      design: {
        concept: 'Two-shot duo portrait',
        naturalLanguage: 'Two girls posing together.',
        sourceFacts: ['Two girls'],
        inferences: [],
        identity: {
          body: { description: 'Slender', tags: '2girls' },
          face: { description: 'Cheerful', tags: '' },
          hair: { description: 'Long silver hair', tags: 'silver hair' },
          eyes: { description: 'Blue eyes', tags: 'blue eyes' },
          skin: { description: 'Fair skin', tags: '' },
          outfit: { description: 'Casual', tags: 'casual' },
          accessories: { description: 'None', tags: '' },
        },
        personality: { disposition: 'Bright', socialBehavior: 'Friendly', emotionalTension: 'None', expressionHabits: ['Smiles often'] },
      },
      presets: [
        { key: 'smile', label: '미소', prompt: 'grin, closed eyes', interpretation: '활짝 웃는 모습' },
      ],
    });
    const afterAiPlan = studio.project(char1.id);
    assert.equal(afterAiPlan.presets.find(p => p.key === 'smile')?.inpaint?.enabled, true, 'AI plan omitting inpaint must preserve user mask');

    // Deleting mask disables it on referencing presets and removes mask file
    const maskDiskPath = studio.maskPath(mask.id);
    assert.equal(existsSync(maskDiskPath), true);
    const delMaskRes = await fetch(`${baseUrl}/api/masks/${mask.id}`, {
      method: 'DELETE',
      headers: { 'x-studio-csrf': csrfToken },
    });
    assert.equal(delMaskRes.status, 200);
    assert.equal(existsSync(maskDiskPath), false);
    assert.equal(studio.project(char1.id).presets[0]!.inpaint?.enabled, false);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await studio.close();
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
