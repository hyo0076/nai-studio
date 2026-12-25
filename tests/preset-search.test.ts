import test from 'node:test';
import assert from 'node:assert/strict';
import type { Preset } from '../src/shared/types.js';
import { matchesPresetSearch } from '../src/ui/presetSearch.js';

function makeSample(overrides: Partial<Preset> = {}): Preset {
  return {
    id: 'p1',
    key: 'happy_smile',
    label: '환한 미소',
    prompt: 'smile, blushing, upper body, peace sign',
    naturalLanguage: 'She flashes a warm bright smile toward the viewer.',
    negativePrompt: 'crying',
    enabled: true,
    resultAssetId: null,
    revision: 1,
    suppressed: false,
    framing: 'upper body',
    width: 1216,
    height: 832,
    ...overrides,
  };
}

test('matchesPresetSearch filters by Korean label, English key, prompt tags, V5 prose, dimensions, slot #number, and status flags', () => {
  const sample = makeSample({
    seed: 98765,
    detachCharacterDesign: true,
    inpaint: { enabled: true, sourceMode: 'preset', strength: 0.7, preserveOutside: true },
  });

  assert.equal(matchesPresetSearch(sample, 0, ''), true);
  assert.equal(matchesPresetSearch(sample, 0, '   '), true);
  assert.equal(matchesPresetSearch(sample, 0, '환한'), true);
  assert.equal(matchesPresetSearch(sample, 0, 'happy_smile'), true);
  assert.equal(matchesPresetSearch(sample, 0, 'peace sign'), true);
  assert.equal(matchesPresetSearch(sample, 0, 'warm bright'), true);
  assert.equal(matchesPresetSearch(sample, 0, '1216x832'), true);
  assert.equal(matchesPresetSearch(sample, 0, '1216×832'), true);
  assert.equal(matchesPresetSearch(sample, 0, '마스크'), true);
  assert.equal(matchesPresetSearch(sample, 0, '독립'), true);
  assert.equal(matchesPresetSearch(sample, 0, '잠금'), true);
  assert.equal(matchesPresetSearch(sample, 14, '#15'), true);
  assert.equal(matchesPresetSearch(sample, 4, '#05'), true);
  assert.equal(matchesPresetSearch(sample, 14, '#16'), false);

  // Multi-token AND query
  assert.equal(matchesPresetSearch(sample, 14, '미소 1216x832 마스크'), true);
  assert.equal(matchesPresetSearch(sample, 14, '미소 1024'), false);
  assert.equal(matchesPresetSearch(makeSample({ enabled: false }), 0, '비활성'), true);
  assert.equal(matchesPresetSearch(makeSample({ enabled: true }), 0, '비활성'), false);
});
