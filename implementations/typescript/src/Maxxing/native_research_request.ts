/**
 * Offline preview of what an external research lookup would disclose.
 *
 * Usage:
 *   const proposal = { topicId: 'topic-a', mode: 'public', need: 'gap' };
 *   const topic = { topicId: 'topic-a', mode: 'public', query: 'example query', expiresAt: 1_000 };
 *   previewResearch(proposal, topic, 0);
 *   // => { kind: 'preview', mode: 'public', query: 'example query', requiresHuman: true }
 *
 * A preview is never authorization. Only the trusted operator's query is ever disclosed.
 */

export type ResearchPreview =
  | { kind: 'denied' }
  | { kind: 'local' }
  | { kind: 'preview'; mode: 'public' | 'signed-in'; query: string; requiresHuman: true };

const idPattern = /^[a-z][a-z0-9-]{0,47}$/;
const queryPattern = /^[\x21-\x7e](?:[\x20-\x7e]{0,118}[\x21-\x7e])?$/;
const maxWindowMs = 900_000;

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return undefined;
    out[key] = descriptor.value;
  }
  return out;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}

function validMode(value: unknown): value is 'public' | 'signed-in' {
  return value === 'public' || value === 'signed-in';
}

function validMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function previewResearch(proposal: unknown, topic: unknown, now: number): ResearchPreview {
  try {
    const p = exactRecord(proposal, ['topicId', 'mode', 'need']);
    const t = exactRecord(topic, ['topicId', 'mode', 'query', 'expiresAt']);
    if (!p || !t || !validMs(now)) return { kind: 'denied' };
    if (!validId(p.topicId) || !validId(t.topicId) || p.topicId !== t.topicId) return { kind: 'denied' };
    if (!validMode(p.mode) || !validMode(t.mode) || p.mode !== t.mode) return { kind: 'denied' };
    if (p.need !== 'gap' && p.need !== 'resolved') return { kind: 'denied' };
    if (typeof t.query !== 'string' || !queryPattern.test(t.query)) return { kind: 'denied' };
    if (!validMs(t.expiresAt)) return { kind: 'denied' };
    const remaining = t.expiresAt - now;
    if (remaining <= 0 || remaining > maxWindowMs) return { kind: 'denied' };
    if (p.need === 'resolved') return { kind: 'local' };
    return { kind: 'preview', mode: t.mode, query: t.query, requiresHuman: true };
  } catch {
    return { kind: 'denied' };
  }
}
