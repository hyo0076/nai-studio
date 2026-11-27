import test from 'node:test';
import assert from 'node:assert/strict';
import type { Asset, Project } from '../src/shared/types';
import { makeCodexRepairRequest } from '../src/shared/codex-request';

const project: Project = {
  id: 'character-one', name: '곽미정', exportName: 'Gwak Mijeong', sheet: 'PRIVATE SHEET', characterTags: '', negativeTags: '',
  revision: 7, references: [], createdAt: '', updatedAt: '',
  presets: [
    { id: 'a', key: 'contempt', label: '같은 이름', prompt: '', negativePrompt: '', enabled: true, revision: 3, suppressed: false, resultAssetId: 'image-a' },
    { id: 'b', key: 'excited', label: '같은 이름', prompt: '', negativePrompt: '', enabled: true, revision: 8, suppressed: false, resultAssetId: 'image-b' },
    { id: 'c', key: 'neutral', label: '미생성', prompt: '', negativePrompt: '', enabled: true, revision: 1, suppressed: false, resultAssetId: null },
  ],
};
const assets: Asset[] = ['a', 'b'].map(key => ({ id: `image-${key}`, projectId: project.id, presetId: key, filename: 'same.png', mime: 'image/png', width: 20, height: 30, size: 100, kind: 'generated', createdAt: '', url: `/assets-store/${key}.png` }));

test('clipboard request identifies only selected images even when labels and filenames match', () => {
  const { text, count } = makeCodexRepairRequest(project, assets, ['image-b']);
  assert.equal(count, 1);
  const targets = JSON.parse(text.slice(text.indexOf('[\n')));
  assert.deepEqual(targets, [{ projectId: 'character-one', characterName: '곽미정', exportName: 'Gwak Mijeong', projectRevision: 7, presetId: 'b', presetKey: 'excited', presetLabel: '같은 이름', presetRevision: 8, assetId: 'image-b' }]);
  assert.ok(!text.includes('PRIVATE SHEET'));
  assert.match(text, /get_asset_for_edit/);
  assert.match(text, /import_edited_asset/);
  assert.match(text, /별도 OpenAI 이미지 API.*하지 마/);
});

test('clipboard request captures multiple current images once and does not mutate state', () => {
  const before = JSON.stringify({ project, assets });
  const request = makeCodexRepairRequest(project, assets, ['image-b', 'image-a', 'image-b']);
  assert.equal(request.count, 2);
  assert.equal(JSON.stringify({ project, assets }), before);
});

test('clipboard request rejects missing, foreign, and replaced selections instead of copying a partial scope', () => {
  assert.throws(() => makeCodexRepairRequest(project, assets, []), /먼저 선택/);
  assert.throws(() => makeCodexRepairRequest(project, assets, ['image-a', 'old-image']), /변경/);
  assert.throws(() => makeCodexRepairRequest(project, assets.map(a => ({ ...a, projectId: 'other' })), ['image-a']), /먼저 선택/);
  assert.throws(() => makeCodexRepairRequest(project, assets.map(a => ({ ...a, presetId: 'other' })), ['image-a']), /먼저 선택/);
  const changed = structuredClone(project); changed.presets[0]!.resultAssetId = 'new-image';
  assert.throws(() => makeCodexRepairRequest(changed, assets, ['image-a']), /먼저 선택/);
});
