import { createHash } from 'node:crypto';
import { failureSignature, type AttemptRecord } from './native_failures.ts';
import type { RepairState } from './native_state.ts';

type Attempt = { id: string; write(name: string, bytes: Buffer): unknown };
type Rejection = { key: string; tree: string; failure: string; attempt: string };
const limit = 64;
const decoder = new TextDecoder('utf-8', { fatal: true });
const sha256 = /^[a-f0-9]{64}$/;
const treeId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const attemptId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

export class RepairStalledError extends Error {}

function isRejection(entry: unknown): entry is Rejection {
  if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 4) return false;
  const { key, tree, failure, attempt } = entry as Record<string, unknown>;
  return typeof key === 'string' && key.length === 64 && sha256.test(key) &&
    typeof tree === 'string' && (tree.length === 40 || tree.length === 64) && treeId.test(tree) &&
    typeof failure === 'string' && failure.length === 64 && sha256.test(failure) &&
    typeof attempt === 'string' && attemptId.test(attempt) && !attempt.includes('\n');
}

export function guardRepair(state: RepairState | undefined, base: string, contract: string, configuration?: unknown) {
  if (!state) return;
  const key = digest(JSON.stringify([base, contract, configuration]));
  const raw = state.read();
  const decoded: unknown = raw === undefined ? [] : JSON.parse(decoder.decode(raw));
  if (!Array.isArray(decoded) || decoded.length > limit || !decoded.every(isRejection)) {
    throw new Error('Invalid repair ledger');
  }
  const entries: Rejection[] = decoded;
  async function stop(attempt: Attempt, previous: Rejection, reason: 'candidate' | 'failure'): Promise<never> {
    await attempt.write('stall.json', Buffer.from(JSON.stringify({ reason, previous })));
    throw new RepairStalledError(reason === 'candidate' ? 'Repair stalled: candidate repeats an earlier rejection' :
      'Repair stalled: a different candidate has the same failure');
  }
  return {
    repairTree(previous: AttemptRecord | undefined) {
      if (previous?.outcome !== 'failed' || !previous.tree ||
        (previous.category !== 'check-failed' && previous.category !== 'review-rejected')) return;
      return entries.findLast(entry => entry.key === key && entry.attempt === previous.attempt && entry.tree === previous.tree)?.tree;
    },
    async check(tree: string, attempt: Attempt) {
      const previous = entries.find(entry => entry.key === key && entry.tree === tree);
      if (previous) await stop(attempt, previous, 'candidate');
    },
    async reject(tree: string, attempt: Attempt, signature: string) {
      const failure = failureSignature('candidate', signature);
      const previous = entries.find(entry => entry.key === key && entry.failure === failure);
      const next = { key, tree, failure, attempt: attempt.id };
      if (!isRejection(next)) throw new Error('Invalid repair rejection');
      entries.push(next);
      if (entries.length > limit) entries.shift();
      state.write(Buffer.from(JSON.stringify(entries)));
      if (previous) await stop(attempt, previous, 'failure');
    },
  };
}
