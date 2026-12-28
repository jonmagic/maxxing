import assert from 'node:assert/strict';
import { previewResearch } from './native_research_request.ts';

export function validateResearchRequestFixture(): void {
  const denied = { kind: 'denied' };
  const topic = (extra: Record<string, unknown> = {}) =>
    ({ topicId: 'topic-a', mode: 'public', query: 'synthetic query', expiresAt: 5_000, ...extra });
  const gap = (extra: Record<string, unknown> = {}) =>
    ({ topicId: 'topic-a', mode: 'public', need: 'gap', ...extra });
  const now = 1_000;

  assert.deepEqual(previewResearch(gap(), topic(), now),
    { kind: 'preview', mode: 'public', query: 'synthetic query', requiresHuman: true });
  assert.deepEqual(previewResearch(gap({ mode: 'signed-in' }), topic({ mode: 'signed-in' }), now),
    { kind: 'preview', mode: 'signed-in', query: 'synthetic query', requiresHuman: true });
  assert.deepEqual(previewResearch(gap({ need: 'resolved' }), topic(), now), { kind: 'local' });

  // Stale and out-of-window expiry
  assert.deepEqual(previewResearch(gap(), topic({ expiresAt: now }), now), denied);
  assert.deepEqual(previewResearch(gap(), topic({ expiresAt: now - 1 }), now), denied);
  assert.deepEqual(previewResearch(gap(), topic({ expiresAt: now + 900_000 }), now).kind, 'preview');
  assert.deepEqual(previewResearch(gap(), topic({ expiresAt: now + 900_001 }), now), denied);
  assert.deepEqual(previewResearch(gap(), topic({ expiresAt: 1.5 }), 0), denied);
  assert.deepEqual(previewResearch(gap(), topic(), -1), denied);
  assert.deepEqual(previewResearch(gap(), topic(), 1.5), denied);
  assert.deepEqual(previewResearch(gap(), topic(), Number.NaN), denied);
  assert.deepEqual(previewResearch(gap(), topic(), '1000' as unknown as number), denied);
  assert.deepEqual(previewResearch(gap(), topic({ expiresAt: '5000' }), now), denied);

  // Mismatches
  assert.deepEqual(previewResearch(gap({ topicId: 'topic-b' }), topic(), now), denied);
  assert.deepEqual(previewResearch(gap({ mode: 'signed-in' }), topic(), now), denied);

  // Malformed shapes and values
  for (const bad of [null, undefined, 'x', 1, [], [gap()], new Map(), Object.create({ topicId: 'topic-a' })]) {
    assert.deepEqual(previewResearch(bad, topic(), now), denied);
    assert.deepEqual(previewResearch(gap(), bad, now), denied);
  }
  assert.deepEqual(previewResearch(gap({ need: 'other' }), topic(), now), denied);
  assert.deepEqual(previewResearch(gap({ topicId: 'topic-a\n' }), topic({ topicId: 'topic-a\n' }), now), denied);
  assert.deepEqual(previewResearch(gap({ topicId: 'Topic' }), topic({ topicId: 'Topic' }), now), denied);
  assert.deepEqual(previewResearch(gap({ topicId: 'a'.repeat(49) }), topic({ topicId: 'a'.repeat(49) }), now), denied);
  assert.equal(previewResearch(gap({ topicId: 'a'.repeat(48) }), topic({ topicId: 'a'.repeat(48) }), now).kind, 'preview');
  const { need: _need, ...missing } = gap();
  assert.deepEqual(previewResearch(missing, topic(), now), denied);
  const { query: _query, ...noQuery } = topic();
  assert.deepEqual(previewResearch(gap(), noQuery, now), denied);
  const inherited = Object.create({ need: 'gap' });
  Object.assign(inherited, { topicId: 'topic-a', mode: 'public', other: 1 });
  assert.deepEqual(previewResearch(inherited, topic(), now), denied);
  const getter = { topicId: 'topic-a', mode: 'public', get need() { return 'gap'; } };
  assert.deepEqual(previewResearch(getter, topic(), now), denied);
  const proxy = new Proxy({}, { ownKeys() { throw new Error('trap'); } });
  assert.deepEqual(previewResearch(proxy, topic(), now), denied);

  // Query bounds
  for (const query of ['', ' lead', 'trail ', 'tab\there', 'line\nbreak', 'caf\u00e9', 'a'.repeat(121), 'end\n', 42]) {
    assert.deepEqual(previewResearch(gap(), topic({ query }), now), denied);
  }
  assert.equal(previewResearch(gap(), topic({ query: 'a' }), now).kind, 'preview');
  assert.equal(previewResearch(gap(), topic({ query: `a${' '.repeat(118)}b` }), now).kind, 'preview');
  assert.equal(previewResearch(gap(), topic({ query: 'a'.repeat(121).slice(1) }), now).kind, 'preview');

  // Disclosure attempts: extra proposal fields are denied and never echoed
  for (const extra of [{ query: 'secret' }, { url: 'https://example.invalid/' }, { profile: 'p' },
    { destination: 'd' }, { args: ['x'] }, { text: 'free text' }]) {
    const result = previewResearch(gap(extra), topic(), now);
    assert.deepEqual(result, denied);
    assert.equal(JSON.stringify(result).includes('secret'), false);
  }
  assert.deepEqual(previewResearch(gap(), topic({ url: 'https://example.invalid/' }), now), denied);

  // Inputs unchanged
  const p = Object.freeze(gap());
  const t = Object.freeze(topic());
  const before = JSON.stringify([p, t]);
  const out = previewResearch(p, t, now);
  assert.equal(JSON.stringify([p, t]), before);
  assert.deepEqual(Object.keys(out).sort(), ['kind', 'mode', 'query', 'requiresHuman']);
}
