import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupPromptTags } from '../src/server/tag-lookup.js';

const row = (name: string, post_count = 10, is_deprecated = false) => ({ name, post_count, is_deprecated, category: 0 });
function mock(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const calls: URL[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString()); calls.push(url);
    assert.equal(url.origin, 'https://danbooru.donmai.us');
    assert.equal(init?.method, 'GET'); assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal instanceof AbortSignal);
    const headers = new Headers(init?.headers);
    assert.equal(headers.has('authorization'), false);
    assert.match(headers.get('user-agent') ?? '', /NAI-Studio/);
    assert.equal(init?.body, undefined);
    assert.equal(url.searchParams.get('limit'), '50');
    return handler(url, init);
  }) as typeof fetch;
  return { calls, fetcher };
}

test('documented NovelAI spellings are local, including renamed symbolic tags', async () => {
  const f = mock(() => { throw new Error('No remote request expected'); });
  const result = await lookupPromptTags({ tags: ['Brown_Eyes', 'tachi-e', 'v', '|_|', ':|'] }, f.fetcher);
  assert.deepEqual(result.results.map(item => item.canonicalNAI), ['brown eyes', 'character image', 'peace sign', 'bar eyes', 'neutral face']);
  assert.ok(result.results.every(item => item.status === 'novelai-documented' && item.sourceURL?.startsWith('https://docs.novelai.net/')));
  assert.equal(f.calls.length, 0);
});

test('batch lookup distinguishes used, deprecated, zero-use and absent records without calling unknown terms invalid', async () => {
  const f = mock(url => Response.json(url.pathname === '/tag_aliases.json' ? [] : [row('tareme', 100), row('big_eyes', 0, true), row('small_eyes', 0)]));
  const result = await lookupPromptTags({ tags: ['tareme', 'big eyes', 'small eyes', 'unconfirmed idea'] }, f.fetcher);
  assert.deepEqual(result.results.map(item => item.status), ['danbooru', 'unverified', 'unverified', 'unverified']);
  assert.equal(result.results[0]!.postCount, 100);
  assert.equal(result.results[1]!.deprecated, true);
  assert.equal(result.results[2]!.postCount, 0);
  assert.equal(result.results[3]!.postCount, undefined);
  assert.match(result.results[3]!.warning!, /무효라는 뜻은 아니다/);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls.find(url => url.pathname === '/tags.json')!.searchParams.get('search[name_normalize]'), 'tareme,big_eyes,small_eyes,unconfirmed_idea');
});

test('an active alias is resolved once and its target is independently checked', async () => {
  const f = mock(url => {
    if (url.pathname === '/tag_aliases.json') {
      assert.equal(url.searchParams.get('search[antecedent_name_comma]'), 'irritated');
      assert.equal(url.searchParams.get('search[status]'), 'active');
      return Response.json([{ antecedent_name: 'irritated', consequent_name: 'annoyed', status: 'active' }]);
    }
    return Response.json(url.searchParams.get('search[name_normalize]') === 'irritated' ? [row('irritated', 0)] : [row('annoyed', 200)]);
  });
  const [result] = (await lookupPromptTags({ tags: ['irritated'] }, f.fetcher)).results;
  assert.equal(result!.status, 'alias'); assert.equal(result!.canonicalNAI, 'annoyed');
  assert.equal(result!.postCount, 200); assert.match(result!.meaningHint!, /약한 짜증/);
  assert.equal(f.calls.length, 3);
});

test('retired or unrelated aliases do not rewrite a requested tag', async () => {
  const f = mock(url => Response.json(url.pathname === '/tags.json' ? [row('smirk')] : [
    { antecedent_name: 'smirk', consequent_name: 'pout', status: 'retired' },
    { antecedent_name: 'unrequested', consequent_name: 'pout', status: 'active' },
  ]));
  const [result] = (await lookupPromptTags({ tags: ['smirk'] }, f.fetcher)).results;
  assert.equal(result!.status, 'danbooru'); assert.equal(result!.canonicalNAI, 'smirk'); assert.equal(f.calls.length, 2);
});

test('an unresolved alias target is not promoted to verified evidence', async () => {
  const f = mock(url => Response.json(url.pathname === '/tags.json' ? [] : [{ antecedent_name: 'old_name', consequent_name: 'missing_target', status: 'active' }]));
  const [result] = (await lookupPromptTags({ tags: ['old name'] }, f.fetcher)).results;
  assert.equal(result!.status, 'unverified'); assert.equal(result!.canonicalNAI, 'missing target');
  assert.equal(f.calls.length, 3);
});

test('service failures preserve local semantics and report unavailable', async () => {
  const f = mock(() => { throw new Error('offline'); });
  const [result] = (await lookupPromptTags({ tags: ['sanpaku'] }, f.fetcher)).results;
  assert.equal(result!.status, 'unavailable'); assert.match(result!.meaningHint!, /흰자/); assert.match(result!.warning!, /조회에 실패/);
});

test('malformed remote metadata is rejected instead of trusting string counts or invented fields', async () => {
  const f = mock(url => Response.json(url.pathname === '/tags.json' ? [{ ...row('tareme'), post_count: '100' }] : []));
  const [result] = (await lookupPromptTags({ tags: ['tareme'] }, f.fetcher)).results;
  assert.equal(result!.status, 'unavailable'); assert.equal(result!.postCount, undefined);
});

test('sentences, prompt lists, wildcards, URLs and weight syntax are never sent to the metadata service', async () => {
  const f = mock(() => { throw new Error('Free-form text must remain local'); });
  const candidates = ['She turns her head away.', 'brown hair, smile', '1.2::tareme::', 'smile\nlooking up', 'https://example.test/private', 'eye*'];
  const result = await lookupPromptTags({ tags: candidates }, f.fetcher);
  assert.ok(result.results.every(item => item.status === 'unverified' && item.warning?.includes('원격 조회하지 않았다')));
  assert.equal(f.calls.length, 0);
});

test('symbolic underscores are preserved while ordinary word tags are normalized', async () => {
  const f = mock(url => Response.json(url.pathname === '/tags.json' ? [row('o_o'), row('narrowed_eyes')] : []));
  const result = await lookupPromptTags({ tags: ['o_o', 'narrowed_eyes'] }, f.fetcher);
  assert.deepEqual(result.results.map(item => item.canonicalNAI), ['o_o', 'narrowed eyes']);
});

test('successful lookups cache evidence across normalized duplicate requests', async () => {
  const f = mock(url => Response.json(url.pathname === '/tags.json' ? [row('narrowed_eyes')] : []));
  const first = await lookupPromptTags({ tags: ['narrowed eyes', 'Narrowed_Eyes'] }, f.fetcher);
  const second = await lookupPromptTags({ tags: ['narrowed_eyes'] }, f.fetcher);
  assert.equal(first.results.length, 2); assert.equal(second.results[0]!.status, 'danbooru'); assert.equal(f.calls.length, 2);
});

test('bounded input rejects empty, oversized and excessive candidate lists before making a request', async () => {
  const f = mock(() => { throw new Error('No request expected'); });
  for (const tags of [[], Array(31).fill('tareme'), ['x'.repeat(161)]]) await assert.rejects(lookupPromptTags({ tags }, f.fetcher));
  assert.equal(f.calls.length, 0);
});

test('object prototype names cannot masquerade as locally documented NovelAI tags', async () => {
  const f = mock(() => Response.json([]));
  const [result] = (await lookupPromptTags({ tags: ['constructor'] }, f.fetcher)).results;
  assert.equal(result!.status, 'unverified'); assert.equal(result!.meaningHint, undefined);
});

test('local offline Danbooru and E621 dictionaries respect ON/OFF flags without network calls', async () => {
  const f = mock(() => { throw new Error('Offline mode must not call remote fetch'); });
  // 1. Danbooru offline ON, E621 OFF
  const dbOnly = await lookupPromptTags({ tags: ['long hair', 'anthro', 'nonexistent wolf tail'] }, f.fetcher, { useLocalDanbooru: true, useLocalE621: false });
  assert.equal(f.calls.length, 0);
  assert.equal(dbOnly.results[0]!.status, 'danbooru');
  assert.ok((dbOnly.results[0]!.danbooruPostCount ?? 0) > 100000);
  assert.equal(dbOnly.results[1]!.e621PostCount, undefined);
  assert.ok((dbOnly.results[2]!.relatedDanbooruTags?.length ?? 0) > 0);
  assert.equal(dbOnly.results[2]!.relatedE621Tags, undefined);

  // 2. Both Danbooru offline ON and E621 ON
  const both = await lookupPromptTags({ tags: ['anthro', 'digitigrade', 'nonexistent wolf snout'] }, f.fetcher, { useLocalDanbooru: true, useLocalE621: true });
  assert.equal(f.calls.length, 0);
  assert.ok(both.results[0]!.status === 'e621' || both.results[0]!.status === 'danbooru+e621');
  assert.ok((both.results[0]!.e621PostCount ?? 0) > 100000);
  assert.ok((both.results[1]!.e621PostCount ?? 0) > 1000);
  assert.ok((both.results[2]!.relatedE621Tags?.length ?? 0) > 0);
});
