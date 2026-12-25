import type { Preset } from '../shared/types';

function normalize(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

/**
 * Instant multi-token AND search across preset label, key, tags, V5 prose,
 * framing, background, dimensions (e.g. "1216x832" / "1024"), slot number ("#12"),
 * and status flags ("마스크", "독립", "잠금", "시드", "비활성", "멀티").
 */
export function matchesPresetSearch(preset: Preset, slotIndex: number, rawQuery: string): boolean {
  const trimmed = normalize(rawQuery).trim();
  if (!trimmed) return true;

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;

  const sizeStr = preset.width && preset.height
    ? `${preset.width}x${preset.height} ${preset.width}×${preset.height} ${preset.width} ${preset.height}`
    : '';
  const extraCharText = (preset.characters ?? [])
    .map(c => `${c.name ?? ''} ${c.prompt ?? ''} ${c.naturalLanguage ?? ''}`)
    .join(' ');
  const flags: string[] = [];
  if (preset.inpaint?.enabled) flags.push('마스크', '인페인트', 'mask', 'inpaint');
  if (preset.detachCharacterDesign) flags.push('독립', 'detach');
  if (preset.seed != null) flags.push('잠금', '시드', 'seed', String(preset.seed));
  if (!preset.enabled) flags.push('비활성', '꺼짐', 'disabled');
  if ((preset.characters?.length ?? 0) > 0) flags.push('멀티', '단체', 'multi');

  const haystack = normalize([
    preset.label,
    preset.key,
    preset.prompt,
    preset.basePrompt ?? '',
    preset.naturalLanguage ?? '',
    preset.negativePrompt ?? '',
    preset.framing ?? '',
    preset.background ?? '',
    preset.interpretation ?? '',
    sizeStr,
    extraCharText,
    flags.join(' '),
  ].join(' '));

  const slotNumber = slotIndex + 1;
  const paddedSlot = String(slotNumber).padStart(2, '0');

  for (const token of tokens) {
    if (token.startsWith('#') && token.length > 1) {
      const targetNum = token.slice(1);
      if (targetNum !== String(slotNumber) && targetNum !== paddedSlot) return false;
      continue;
    }
    const normalizedToken = token.replace(/×/g, 'x');
    if (!haystack.includes(token) && !haystack.includes(normalizedToken)) {
      return false;
    }
  }
  return true;
}
