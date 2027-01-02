import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { detectStyleMismatch, STYLE_MISMATCH_CHARACTER_MIN_ASSETS, STYLE_MISMATCH_FOLDER_MIN_ASSETS } from '../src/shared/style-signature.js';
import type { Asset, StylePreset } from '../src/shared/types.js';

const samplePng = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#f5a9c4' } }).png().toBuffer();

test('generationSummary resolves used style name retroactively and detectStyleMismatch enforces test-safe thresholds', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nai-style-mismatch-'));
  const store = new Store(dir, Buffer.alloc(32, 77));
  const studio = new Studio(store, { startWorker: false });
  try {
    const stylePixel: StylePreset = store.put('styles', {
      id: 'st-pixel',
      name: '16비트 픽셀 화풍',
      stylePrompt: 'pixel art, 16-bit',
      qualityPrompt: 'best quality',
      suffixPrompt: '',
      negativePrompt: 'blurry',
    });
    const styleWater: StylePreset = store.put('styles', {
      id: 'st-water',
      name: '수채화 화풍',
      stylePrompt: 'watercolor (medium), pastel',
      qualityPrompt: 'best quality',
      suffixPrompt: '',
      negativePrompt: 'blurry',
    });

    const pixelSettings = { ...store.settings, stylePrompt: stylePixel.stylePrompt, qualityPrompt: stylePixel.qualityPrompt, suffixPrompt: stylePixel.suffixPrompt };
    const waterSettings = { ...store.settings, stylePrompt: styleWater.stylePrompt, qualityPrompt: styleWater.qualityPrompt, suffixPrompt: styleWater.suffixPrompt };

    const folder = studio.createFolder({ name: '테미' });
    const charA = studio.createProject({ name: '테미 (후드)', folderId: folder.id, characterTags: '1girl, orange hair', includeDefaultPresets: false });
    const charNewInFolder = studio.createProject({ name: '테미 (저지)', folderId: folder.id, characterTags: '1girl, orange hair', includeDefaultPresets: false });
    const unfiledChar1 = studio.createProject({ name: '미분류1', folderId: null, characterTags: '1girl, blue hair', includeDefaultPresets: false });
    const unfiledChar2 = studio.createProject({ name: '미분류2', folderId: null, characterTags: '1girl, green hair', includeDefaultPresets: false });

    const attachGenerated = async (projId: string, key: string, settings: typeof pixelSettings) => {
      const preset = studio.addPreset(projId, { key, label: key, prompt: 'smile' });
      // Save legacy-style generation metadata (no stylePresetId/styleName) to verify retroactive resolution
      return studio.saveAsset(projId, preset.id, samplePng, 'generated', `${key}.png`, true, {
        prompt: `${settings.stylePrompt}, smile`,
        negativePrompt: 'blurry',
        seed: 12345,
        settings,
      });
    };

    // 1. Add 4 images (below character threshold 5) -> switching style MUST NOT trigger warning (style testing!)
    for (let i = 1; i <= STYLE_MISMATCH_CHARACTER_MIN_ASSETS - 1; i++) {
      await attachGenerated(charA.id, `p${i}`, pixelSettings);
    }
    studio.saveSettings({ stylePrompt: styleWater.stylePrompt, qualityPrompt: styleWater.qualityPrompt, suffixPrompt: styleWater.suffixPrompt });
    const slim4 = JSON.parse(store.serializedState()) as ReturnType<Store['state']>;
    const assetMap4 = new Map(slim4.assets.map((a: Asset) => [a.id, a]));
    const firstAsset = slim4.assets.find((a: Asset) => a.projectId === charA.id)!;
    assert.equal(firstAsset.generationSummary?.styleName, '16비트 픽셀 화풍');
    assert.equal(firstAsset.generationSummary?.stylePresetId, stylePixel.id);

    const charA4 = slim4.projects.find(p => p.id === charA.id)!;
    assert.equal(
      detectStyleMismatch({
        targets: [charA4],
        allProjects: slim4.projects,
        folders: slim4.folders,
        assetMap: assetMap4,
        styles: slim4.styles,
        globalSettings: slim4.settings,
      }),
      null,
      '4 test images must NOT trigger style mismatch warning',
    );

    // 2. Add 5th image in pixel style -> switching to watercolor MUST trigger character mismatch warning!
    await attachGenerated(charA.id, `p${STYLE_MISMATCH_CHARACTER_MIN_ASSETS}`, pixelSettings);
    const slim5 = JSON.parse(store.serializedState()) as ReturnType<Store['state']>;
    const assetMap5 = new Map(slim5.assets.map((a: Asset) => [a.id, a]));
    const charA5 = slim5.projects.find(p => p.id === charA.id)!;
    const mismatch5 = detectStyleMismatch({
      targets: [charA5],
      allProjects: slim5.projects,
      folders: slim5.folders,
      assetMap: assetMap5,
      styles: slim5.styles,
      globalSettings: slim5.settings,
    });
    assert.ok(mismatch5, '5 established images with different style must warn');
    assert.equal(mismatch5.scope, 'character');
    assert.equal(mismatch5.dominantStyleName, '16비트 픽셀 화풍');
    assert.equal(mismatch5.dominantMatchedStyleId, stylePixel.id);
    assert.equal(mismatch5.currentStyleName, '수채화 화풍');
    assert.equal(mismatch5.dominantCount, 5);

    // Dismissing same key suppresses repeat warning
    const dismissed = new Set([mismatch5.dismissKey]);
    assert.equal(
      detectStyleMismatch({
        targets: [charA5],
        allProjects: slim5.projects,
        folders: slim5.folders,
        assetMap: assetMap5,
        styles: slim5.styles,
        globalSettings: slim5.settings,
        dismissedKeys: dismissed,
      }),
      null,
    );

    // Matching style produces NO warning
    assert.equal(
      detectStyleMismatch({
        targets: [charA5],
        allProjects: slim5.projects,
        folders: slim5.folders,
        assetMap: assetMap5,
        styles: slim5.styles,
        globalSettings: pixelSettings,
      }),
      null,
    );

    // 3. Bring folder total to 8 pixel images -> brand-new sibling charNewInFolder (0 images) triggers folder mismatch!
    for (let i = STYLE_MISMATCH_CHARACTER_MIN_ASSETS + 1; i <= STYLE_MISMATCH_FOLDER_MIN_ASSETS; i++) {
      await attachGenerated(charA.id, `p${i}`, pixelSettings);
    }
    const slim8 = JSON.parse(store.serializedState()) as ReturnType<Store['state']>;
    const assetMap8 = new Map(slim8.assets.map((a: Asset) => [a.id, a]));
    const newSibling = slim8.projects.find(p => p.id === charNewInFolder.id)!;
    const folderMismatch = detectStyleMismatch({
      targets: [newSibling],
      allProjects: slim8.projects,
      folders: slim8.folders,
      assetMap: assetMap8,
      styles: slim8.styles,
      globalSettings: slim8.settings,
    });
    assert.ok(folderMismatch, 'New outfit character in 8-image named folder must trigger folder mismatch');
    assert.equal(folderMismatch.scope, 'folder');
    assert.equal(folderMismatch.scopeName, '테미');
    assert.equal(folderMismatch.dominantStyleName, '16비트 픽셀 화풍');

    // 4. Unfiled characters NEVER trigger cross-character folder warnings
    for (let i = 1; i <= 10; i++) {
      await attachGenerated(unfiledChar1.id, `u${i}`, pixelSettings);
    }
    const slimUnfiled = JSON.parse(store.serializedState()) as ReturnType<Store['state']>;
    const assetMapUnfiled = new Map(slimUnfiled.assets.map((a: Asset) => [a.id, a]));
    const unfiledTarget = slimUnfiled.projects.find(p => p.id === unfiledChar2.id)!;
    assert.equal(
      detectStyleMismatch({
        targets: [unfiledTarget],
        allProjects: slimUnfiled.projects,
        folders: slimUnfiled.folders,
        assetMap: assetMapUnfiled,
        styles: slimUnfiled.styles,
        globalSettings: waterSettings,
      }),
      null,
      'Unfiled characters must never trigger folder-level mismatch from unrelated unfiled projects',
    );
  } finally {
    await studio.close();
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
