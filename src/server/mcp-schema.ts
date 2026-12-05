import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

/** Advertise one primitive type; retain legacy null calls without changing the internal/UI schema. */
export const mcpFolderId = z.preprocess(value => value === null ? 'unfiled' : value,
  z.string().min(1).max(36).refine(value => value === 'unfiled' || z.string().uuid().safeParse(value).success, '폴더 UUID 또는 unfiled를 사용하세요.')
    .describe('폴더 UUID. 미분류는 문자열 unfiled를 사용합니다.'))
  .transform(value => value === 'unfiled' ? null : value);

const VERTEX_UNSUPPORTED_KEYS = new Set([
  '$schema',
  '$defs',
  'definitions',
  'additionalProperties',
  'multipleOf',
  'pattern',
  'minLength',
  'maxLength',
  'exclusiveMaximum',
  'const',
  'default',
  'title',
  'propertyNames',
  'uniqueItems',
]);

function sanitizeWireSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeWireSchema);
  if (!node || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;

  // Flatten anyOf / oneOf nullable unions (e.g. [{ type: 'integer' }, { type: 'null' }]) that Vertex AI rejects
  for (const unionKey of ['anyOf', 'oneOf'] as const) {
    if (Array.isArray(src[unionKey])) {
      const branches = src[unionKey] as Array<Record<string, unknown>>;
      const nonNull = branches.filter(b => b && b.type !== 'null');
      const hasNull = nonNull.length < branches.length;
      if (nonNull.length >= 1) {
        const merged: Record<string, unknown> = { ...src, ...nonNull[0] };
        delete merged.anyOf;
        delete merged.oneOf;
        if (hasNull) merged.nullable = true;
        return sanitizeWireSchema(merged);
      }
    }
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(src)) {
    if (VERTEX_UNSUPPORTED_KEYS.has(key)) continue;
    if (key === 'exclusiveMinimum' && typeof value === 'number') {
      if (out.minimum === undefined) out.minimum = src.type === 'integer' ? Math.floor(value) + 1 : value;
      continue;
    }
    if (key === 'type' && Array.isArray(value)) {
      const nonNull = value.find(t => t !== 'null') ?? 'string';
      out.type = String(nonNull);
      if (value.includes('null')) out.nullable = true;
      continue;
    }
    out[key] = sanitizeWireSchema(value);
  }
  if (out.type === 'object' && out.properties && typeof out.properties === 'object' && Array.isArray(out.required)) {
    const propKeys = new Set(Object.keys(out.properties as Record<string, unknown>));
    const filteredReq = (out.required as unknown[]).filter(r => typeof r === 'string' && propKeys.has(r));
    if (filteredReq.length) out.required = filteredReq;
    else delete out.required;
  }
  return out;
}

/**
 * Risu/Vertex/Gemini bridges may reject $ref, $schema, additionalProperties, exclusiveMinimum, multipleOf, pattern, or nullable anyOf.
 * Emit a clean Vertex-safe inlined JSON Schema for discovery; tools/call still validates strictly with Zod.
 */
export function inlineToolSchema(schema: z.ZodTypeAny): Tool['inputSchema'] {
  const raw = zodToJsonSchema(schema, { $refStrategy: 'none', target: 'jsonSchema7', effectStrategy: 'input' });
  if (!('type' in raw) || raw.type !== 'object') throw new Error('MCP 도구 입력은 객체여야 합니다.');
  return sanitizeWireSchema(raw) as Tool['inputSchema'];
}
