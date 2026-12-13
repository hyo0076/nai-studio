import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { z } from 'zod';
import type { Asset, LlmProfile, Preset, Project, Settings } from '../shared/types.js';
import { composePrompt, Studio, StudioError } from './studio.js';
import { getVertexAccessToken, resolveVertexEndpoint, validateServiceAccountJsonText } from './llm-agent.js';

const MAX_PIXELS = 40_000_000;

export const externalImageGenerateSchema = z.object({
  projectId: z.string().trim().min(1).max(160),
  presetIds: z.array(z.string().trim().min(1).max(160)).min(1).max(50),
  engine: z.enum(['gpt', 'gemini']),
  profileId: z.string().trim().min(1).max(160),
  model: z.string().trim().min(1).max(160),
  quality: z.enum(['auto', 'low', 'medium', 'high']).optional(),
  imageSize: z.enum(['1K', '2K', '4K']).optional(),
  includeReferences: z.boolean().optional(),
  fitTargetSize: z.boolean().optional(),
  extraInstruction: z.string().max(4000).optional(),
}).strict();

export type ExternalImageGenerateInput = z.infer<typeof externalImageGenerateSchema>;

const GEMINI_ASPECT_RATIOS: ReadonlyArray<readonly [string, number]> = [
  ['1:1', 1],
  ['2:3', 2 / 3],
  ['3:2', 3 / 2],
  ['3:4', 3 / 4],
  ['4:3', 4 / 3],
  ['4:5', 4 / 5],
  ['5:4', 5 / 4],
  ['9:16', 9 / 16],
  ['16:9', 16 / 9],
  ['21:9', 21 / 9],
];

export function pickClosestGeminiAspectRatio(width: number, height: number): string {
  const ratio = Math.max(width, 1) / Math.max(height, 1);
  let best = GEMINI_ASPECT_RATIOS[0]!;
  let bestDiff = Math.abs(Math.log(ratio / best[1]));
  for (const candidate of GEMINI_ASPECT_RATIOS) {
    const diff = Math.abs(Math.log(ratio / candidate[1]));
    if (diff < bestDiff) { best = candidate; bestDiff = diff; }
  }
  return best[0];
}

export function pickClosestGptSize(width: number, height: number): '1024x1024' | '1024x1536' | '1536x1024' {
  const ratio = Math.max(width, 1) / Math.max(height, 1);
  if (ratio <= 0.85) return '1024x1536';
  if (ratio >= 1.18) return '1536x1024';
  return '1024x1024';
}

function sanitizeSecret(msg: string, secret: string): string {
  let out = msg;
  if (secret && secret.length >= 4) out = out.split(secret).join('[REDACTED]');
  out = out.replace(/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g, '[REDACTED_PRIVATE_KEY]');
  return out.length > 500 ? `${out.slice(0, 500)}…` : out;
}

function buildExternalPrompt(
  settings: Settings,
  project: Project,
  preset: Preset,
  extraInstruction?: string,
  resolveProject?: (projectId: string) => Project | undefined,
): string {
  const composed = composePrompt(settings, project, preset, resolveProject);
  const sections: string[] = [];
  if (composed.prompt.trim()) sections.push(composed.prompt.trim());
  if (preset.interpretation?.trim()) {
    sections.push(`Expression & scene direction: ${preset.interpretation.trim()}`);
  }
  if (preset.characterPosition) {
    sections.push(`Subject placement on canvas: x=${preset.characterPosition.x.toFixed(2)} (0=left, 1=right), y=${preset.characterPosition.y.toFixed(2)} (0=top, 1=bottom).`);
  }
  if (extraInstruction?.trim()) {
    sections.push(extraInstruction.trim());
  }
  if (composed.negativePrompt.trim()) {
    sections.push(`Avoid: ${composed.negativePrompt.trim()}`);
  }
  return sections.join('\n\n');
}

async function generateWithGptImage(
  profile: LlmProfile,
  apiKey: string,
  model: string,
  prompt: string,
  options: {
    width: number;
    height: number;
    quality?: 'auto' | 'low' | 'medium' | 'high';
    transparent?: boolean;
    references: Array<{ bytes: Buffer; mime: string; filename: string }>;
  },
): Promise<Buffer> {
  const root = profile.baseUrl.replace(/\/+$/, '');
  const size = pickClosestGptSize(options.width, options.height);
  const quality = options.quality ?? 'medium';
  const background = options.transparent ? 'transparent' : 'auto';
  const timeout = AbortSignal.timeout(180_000);

  let res: Response;
  if (options.references.length > 0) {
    const endpoint = root.endsWith('/images/edits') ? root : `${root}/images/edits`;
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', prompt);
    form.append('size', size);
    form.append('quality', quality);
    form.append('background', background);
    form.append('output_format', 'png');
    for (let i = 0; i < options.references.length; i++) {
      const ref = options.references[i]!;
      const blob = new Blob([new Uint8Array(ref.bytes)], { type: ref.mime || 'image/png' });
      form.append('image[]', blob, ref.filename || `ref_${i + 1}.png`);
    }
    res = await fetch(endpoint, {
      method: 'POST',
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      body: form,
      signal: timeout,
    });
  } else {
    const endpoint = root.endsWith('/images/generations') ? root : `${root}/images/generations`;
    const body: Record<string, unknown> = {
      model,
      prompt,
      size,
      quality,
      background,
      output_format: 'png',
    };
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: timeout,
    });
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new StudioError(`GPT 이미지 생성 오류 (${res.status}): ${sanitizeSecret(errText || res.statusText, apiKey)}`, res.status >= 400 && res.status < 500 ? 400 : 502);
  }
  const json = await res.json() as { data?: Array<{ b64_json?: string; url?: string }> };
  const first = json.data?.[0];
  if (first?.b64_json) {
    return Buffer.from(first.b64_json, 'base64');
  }
  if (first?.url && /^https?:\/\//i.test(first.url)) {
    const imgRes = await fetch(first.url, { signal: AbortSignal.timeout(60_000) });
    if (!imgRes.ok) throw new StudioError(`GPT 생성 이미지 다운로드 실패 (${imgRes.status})`, 502);
    return Buffer.from(await imgRes.arrayBuffer());
  }
  throw new StudioError('GPT 이미지 생성 응답에 이미지 데이터가 없습니다.', 502);
}

async function generateWithGeminiImage(
  profile: LlmProfile,
  apiKey: string,
  model: string,
  prompt: string,
  options: {
    width: number;
    height: number;
    imageSize?: '1K' | '2K' | '4K';
    references: Array<{ bytes: Buffer; mime: string; filename: string }>;
  },
): Promise<Buffer> {
  const timeout = AbortSignal.timeout(180_000);
  const trimmedKey = apiKey.trim();
  const isVertex = profile.provider === 'vertex';
  const useServiceAccount = isVertex && (profile.vertexAuthMode === 'service-account' || trimmedKey.startsWith('{'));
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let endpoint: string;

  if (isVertex) {
    if (useServiceAccount) {
      const sa = validateServiceAccountJsonText(trimmedKey);
      const token = await getVertexAccessToken(sa, timeout);
      endpoint = resolveVertexEndpoint(profile.baseUrl, model, {
        useServiceAccount: true,
        projectId: profile.vertexProjectId || sa.project_id,
        location: profile.vertexLocation,
      });
      headers.Authorization = `Bearer ${token}`;
    } else {
      endpoint = resolveVertexEndpoint(profile.baseUrl, model, {
        useServiceAccount: false,
        projectId: profile.vertexProjectId,
        location: profile.vertexLocation,
      });
      if (trimmedKey) headers['x-goog-api-key'] = trimmedKey;
    }
  } else {
    const root = profile.baseUrl.replace(/\/+$/, '');
    endpoint = `${root}/models/${encodeURIComponent(model)}:generateContent`;
    if (trimmedKey) headers['x-goog-api-key'] = trimmedKey;
  }

  const parts: Array<Record<string, unknown>> = [];
  for (const ref of options.references) {
    parts.push({
      inlineData: {
        mimeType: ref.mime || 'image/png',
        data: ref.bytes.toString('base64'),
      },
    });
  }
  parts.push({ text: prompt });

  const aspectRatio = pickClosestGeminiAspectRatio(options.width, options.height);
  const imageConfig: Record<string, unknown> = {
    aspectRatio,
    ...(options.imageSize ? { imageSize: options.imageSize } : {}),
  };
  const safetyThreshold = profile.geminiSafetyThreshold && profile.geminiSafetyThreshold !== 'default'
    ? profile.geminiSafetyThreshold
    : undefined;
  const safetySettings = safetyThreshold
    ? [
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: safetyThreshold },
        { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: safetyThreshold },
        { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: safetyThreshold },
        { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: safetyThreshold },
      ]
    : undefined;

  const body: Record<string, unknown> = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig,
    },
    ...(safetySettings ? { safetySettings } : {}),
  };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: timeout,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new StudioError(`${isVertex ? 'Vertex' : 'Gemini'} 이미지 생성 오류 (${res.status}): ${sanitizeSecret(errText || res.statusText, apiKey)}`, res.status >= 400 && res.status < 500 ? 400 : 502);
  }

  const json = await res.json() as {
    candidates?: Array<{
      finishReason?: string;
      content?: {
        parts?: Array<{
          text?: string;
          inlineData?: { mimeType?: string; data?: string };
          inline_data?: { mime_type?: string; data?: string };
        }>;
      };
    }>;
  };
  const cand = json.candidates?.[0];
  const respParts = cand?.content?.parts ?? [];
  for (const part of respParts) {
    const data = part.inlineData?.data ?? part.inline_data?.data;
    if (typeof data === 'string' && data.length > 0) {
      return Buffer.from(data, 'base64');
    }
  }
  const textNote = respParts.map(p => p.text).filter(Boolean).join(' ').trim();
  throw new StudioError(
    `Gemini 이미지 응답에 이미지가 포함되지 않았습니다.${cand?.finishReason ? ` (사유: ${cand.finishReason})` : ''}${textNote ? ` — ${textNote.slice(0, 180)}` : ''}`,
    502,
  );
}

export async function generateExternalPresetImages(studio: Studio, rawInput: unknown) {
  const input = externalImageGenerateSchema.parse(rawInput);
  const project = studio.project(input.projectId);
  const profile = studio.store.getLlmProfile(input.profileId);
  if (!profile) throw new StudioError('선택한 AI API 프로필을 찾을 수 없습니다.', 404);
  if (input.engine === 'gpt' && profile.provider !== 'openai-compatible') {
    throw new StudioError('GPT 이미지 생성에는 OpenAI 호환 API 프로필을 선택해 주세요.');
  }
  if (input.engine === 'gemini' && profile.provider !== 'gemini' && profile.provider !== 'vertex') {
    throw new StudioError('Gemini 이미지 생성에는 Google Gemini 또는 Vertex AI API 프로필을 선택해 주세요.');
  }
  const apiKey = studio.store.llmApiKey(profile.id);
  const projectSettings = studio.resolveProjectSettings(project);
  const targets = [...new Set(input.presetIds)].map(pid => studio.preset(project, pid));

  const references: Array<{ bytes: Buffer; mime: string; filename: string }> = [];
  if (input.includeReferences !== false) {
    for (const ref of project.references.filter(r => r.enabled).slice(0, 4)) {
      const refAsset = studio.store.get<Asset>('assets', ref.assetId);
      if (!refAsset) continue;
      try {
        const bytes = await readFile(studio.assetPath(refAsset.id));
        references.push({ bytes, mime: refAsset.mime, filename: refAsset.filename });
      } catch { /* skip missing ref file */ }
    }
  }

  const results: Array<{ presetId: string; presetKey: string; asset: Asset; originalAsset?: Asset }> = [];
  for (const preset of targets) {
    const freshProject = studio.project(project.id);
    const freshPreset = studio.preset(freshProject, preset.id);
    const width = freshPreset.width ?? projectSettings.width;
    const height = freshPreset.height ?? projectSettings.height;
    const promptText = buildExternalPrompt(projectSettings, freshProject, freshPreset, input.extraInstruction, pid => studio.store.get<Project>('projects', pid));
    if (!promptText.trim()) {
      throw new StudioError(`${freshPreset.label}: 생성할 프롬프트가 비어 있습니다.`);
    }

    const rawBytes = input.engine === 'gpt'
      ? await generateWithGptImage(profile, apiKey, input.model, promptText, {
          width,
          height,
          quality: input.quality,
          transparent: projectSettings.background === 'transparent',
          references,
        })
      : await generateWithGeminiImage(profile, apiKey, input.model, promptText, {
          width,
          height,
          imageSize: input.imageSize,
          references,
        });

    const meta = await sharp(rawBytes, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).metadata();
    const ext = meta.format === 'jpeg' ? 'jpg' : (meta.format ?? 'png');
    const filename = `${freshPreset.key}-${input.engine}.${ext}`;
    const generationMeta: Asset['generation'] = {
      prompt: promptText,
      negativePrompt: '',
      seed: 0,
      settings: { ...projectSettings, width, height },
    };

    const needsFit = Boolean(
      input.fitTargetSize && width > 0 && height > 0
      && (meta.width !== width || meta.height !== height),
    );
    if (needsFit) {
      const originalAsset = await studio.saveAsset(freshProject.id, freshPreset.id, rawBytes, 'generated', filename, false, generationMeta);
      const fitted = await sharp(rawBytes, { limitInputPixels: MAX_PIXELS, failOn: 'error' })
        .rotate()
        .resize(width, height, { fit: 'cover', position: 'attention' })
        .png()
        .toBuffer();
      const asset = await studio.saveAsset(freshProject.id, freshPreset.id, fitted, 'generated', `${freshPreset.key}-${input.engine}-${width}x${height}.png`, true, generationMeta);
      results.push({ presetId: freshPreset.id, presetKey: freshPreset.key, asset, originalAsset });
    } else {
      const asset = await studio.saveAsset(freshProject.id, freshPreset.id, rawBytes, 'generated', filename, true, generationMeta);
      results.push({ presetId: freshPreset.id, presetKey: freshPreset.key, asset });
    }
  }

  return {
    ok: true as const,
    engine: input.engine,
    model: input.model,
    count: results.length,
    results,
  };
}
