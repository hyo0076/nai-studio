import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp } from '../src/server/index.js';
import { LlmAgentManager } from '../src/server/llm-agent.js';
import { evaluateCbs, parseRisuPresetFile, parseToggleDefinitions, renderRisuPresetPrompt } from '../src/server/risup.js';
import type { LlmRunState, RisuPromptPresetSummary } from '../src/shared/types.js';

test('parseToggleDefinitions parses groups, selects, booleans, texts, and dividers', () => {
  const raw = `
langg=RP언어=select=한출,영출,일출
=OOC 모드=group
OOC=OOC 모드
customPOV=커스텀시점=text
=구분선=divider
==groupEnd
`;
  const controls = parseToggleDefinitions(raw);
  assert.deepEqual(controls, [
    { kind: 'select', key: 'langg', label: 'RP언어', options: ['한출', '영출', '일출'] },
    { kind: 'group', label: 'OOC 모드' },
    { kind: 'boolean', key: 'OOC', label: 'OOC 모드' },
    { kind: 'text', key: 'customPOV', label: '커스텀시점' },
    { kind: 'divider', label: '구분선' },
    { kind: 'groupEnd' },
  ]);
});

test('evaluateCbs handles #if, #if_pure, #when, {{? expr}}, equal, getglobalvar, and comments', () => {
  const tpl = `
{{// hidden comment}}
{{#if_pure {{? {{getglobalvar::toggle_langg}} == 0}}}}한국어 출력{{/if}}
{{#if_pure {{? {{getglobalvar::toggle_langg}} == 1}}}}English output{{/if}}
{{#if {{equal::{{getglobalvar::toggle_OOC}}::1}}}}OOC ON{{/if}}
{{#when::keep::{{equal::{{getglobalvar::toggle_mode}}::2}}}}MODE_2{{:else}}OTHER_MODE{{/when}}
`;
  const r1 = evaluateCbs(tpl, { toggle_langg: '0', toggle_OOC: '1', toggle_mode: '2' });
  assert.ok(r1.includes('한국어 출력'));
  assert.equal(r1.includes('English output'), false);
  assert.ok(r1.includes('OOC ON'));
  assert.ok(r1.includes('MODE_2'));
  assert.equal(r1.includes('hidden comment'), false);

  const r2 = evaluateCbs(tpl, { toggle_langg: '1', toggle_OOC: '0', toggle_mode: '0' });
  assert.equal(r2.includes('한국어 출력'), false);
  assert.ok(r2.includes('English output'));
  assert.equal(r2.includes('OOC ON'), false);
  assert.ok(r2.includes('OTHER_MODE'));
});

test('RisuAI preset HTTP import, variable toggle update, preview, and injection into built-in agent system prompt', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-risup-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5] }) });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    // 1. Test JSON preset import + variable toggle + live preview
    const samplePresetJson = JSON.stringify({
      name: '테스트 리스 프리셋',
      customPromptTemplateToggle: 'style=스타일=select=달달,시리어스\nstrict=엄격모드\n',
      promptTemplate: [
        { type: 'plain', role: 'system', name: '스타일', text: '{{#if_pure {{? {{getglobalvar::toggle_style}} == 0}}}}SWEET_MODE{{/if}}{{#if_pure {{? {{getglobalvar::toggle_style}} == 1}}}}SERIOUS_MODE{{/if}}' },
        { type: 'plain', role: 'system', name: '엄격', text: '{{#if {{equal::{{getglobalvar::toggle_strict}}::1}}}}STRICT_ON{{/if}}' },
        { type: 'chat', name: '과거 챗' },
      ],
    });
    const form = new FormData();
    form.append('file', new Blob([samplePresetJson], { type: 'application/json' }), 'sample.json');
    const impRes = await origFetch(`${baseUrl}/api/llm/risu-presets/import`, {
      method: 'POST',
      headers: { 'x-studio-csrf': csrfToken },
      body: form,
    });
    assert.equal(impRes.status, 201);
    const created = await impRes.json() as RisuPromptPresetSummary;
    assert.equal(created.name, '테스트 리스 프리셋');
    assert.equal(created.controls.length, 2);

    // Activate preset and flip variables
    const patchRes = await origFetch(`${baseUrl}/api/llm/risu-presets/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ enabled: true, variables: { toggle_style: '1', toggle_strict: '1' } }),
    });
    assert.equal(patchRes.status, 200);

    const preview = await (await origFetch(`${baseUrl}/api/llm/risu-presets/${created.id}/preview`)).json() as { rendered: string; activeBlockCount: number };
    assert.ok(preview.rendered.includes('SERIOUS_MODE'));
    assert.ok(preview.rendered.includes('STRICT_ON'));
    assert.equal(preview.rendered.includes('SWEET_MODE'), false);

    // 2. Verify active Risu preset is automatically prepended into built-in agent system prompt
    const profile = store.addLlmProfile({
      name: 'MockLLM', provider: 'openai-compatible', baseUrl: 'https://mock.risup.local/v1', model: 'gpt-risup', apiKey: 'sk-risup-1234',
    });
    let capturedSystem = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
      capturedSystem = body.messages[0]?.content ?? '';
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '리스 프리셋 확인 완료!' } }],
        usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const started = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'chat', instruction: '안녕' }),
    })).json() as LlmRunState;

    // Wait for completion
    let finished = started;
    for (let i = 0; i < 40 && finished.status === 'running'; i++) {
      await new Promise(r => setTimeout(r, 25));
      finished = await (await origFetch(`${baseUrl}/api/llm/runs/${started.id}`)).json() as LlmRunState;
    }
    assert.equal(finished.status, 'completed');
    assert.ok(capturedSystem.includes('SERIOUS_MODE'));
    assert.ok(capturedSystem.includes('STRICT_ON'));

    // 3. Also verify real .risup binary file if present locally
    const realRisup = 'c:\\Users\\di007\\Downloads\\바드 프롬프트 젬4 1.1.risup';
    if (existsSync(realRisup)) {
      const parsedReal = parseRisuPresetFile('바드 프롬프트 젬4 1.1.risup', readFileSync(realRisup));
      assert.equal(parsedReal.name, '바드 프롬프트 젬4 1.1');
      assert.ok(parsedReal.controls.length >= 40);
      assert.ok(parsedReal.blocks.length >= 100);
      const renderedDefault = renderRisuPresetPrompt(parsedReal);
      assert.ok(renderedDefault.activeBlockCount > 0);
      parsedReal.variables.toggle_OOC = '1';
      const renderedOoc = renderRisuPresetPrompt(parsedReal);
      assert.notEqual(renderedDefault.rendered, renderedOoc.rendered);
    }

    // 4. Delete preset cleanly
    const delRes = await origFetch(`${baseUrl}/api/llm/risu-presets/${created.id}`, {
      method: 'DELETE',
      headers: { 'x-studio-csrf': csrfToken },
    });
    assert.equal(delRes.status, 200);
    const remaining = await (await origFetch(`${baseUrl}/api/llm/risu-presets`)).json() as RisuPromptPresetSummary[];
    assert.equal(remaining.length, 0);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
