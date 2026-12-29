import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const keys = ['Goal-Id', 'Ambition-Id', 'Contract-Hash'] as const;
export type Key = typeof keys[number];
export type Trailers = Readonly<Record<Key, string>>;
export type HistoryCommit = { tree: string; parents: readonly string[]; trailers: Buffer };

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`Native Git: ${message}`);
}

export function trailerValue(key: Key | 'Attempt-Id', value: string): boolean {
  return key === 'Contract-Hash' ? value.length === 64 && /^[a-f0-9]{64}$/.test(value) :
    value.length <= 256 && /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._-]/.test(value);
}

function trailerFields(block: Buffer): Map<string, [string, string][]> {
  const found = new Map<string, [string, string][]>();
  if (!block.length) return found;
  requireThat(block[block.length - 1] === 10 && !block.includes(0), 'invalid canonical trailer framing');
  for (const line of utf8.decode(block).slice(0, -1).split('\n')) {
    const colon = line.indexOf(':');
    requireThat(colon > 0 && line[colon + 1] === ' ', 'invalid canonical trailer line');
    const name = line.slice(0, colon);
    const key = name.toLowerCase();
    const entries = found.get(key) ?? [];
    entries.push([name, line.slice(colon + 2)]);
    found.set(key, entries);
  }
  return found;
}

function unique(fields: ReturnType<typeof trailerFields>, key: string): string | undefined {
  const entries = fields.get(key.toLowerCase());
  return entries?.length === 1 && entries[0][0] === key ? entries[0][1] : undefined;
}

export function trailerMatch(block: Buffer, expected: Trailers): boolean {
  return matches(trailerFields(block), expected);
}

function matches(fields: ReturnType<typeof trailerFields>, expected: Trailers): boolean {
  return keys.every(key => {
    const value = unique(fields, key);
    return value !== undefined && trailerValue(key, value) && value === expected[key];
  });
}

export function landingIdentity(block: Buffer) {
  const fields = trailerFields(block);
  for (const key of [...keys, 'Attempt-Id'] as const) {
    const value = unique(fields, key);
    if (value === undefined || !trailerValue(key, value)) return undefined;
  }
  if (!fields.has('rollback-of')) return {
    goalId: unique(fields, 'Goal-Id')!, contractHash: unique(fields, 'Contract-Hash')!,
    ambitionId: unique(fields, 'Ambition-Id')!, attemptId: unique(fields, 'Attempt-Id')!,
  };
}

export function landingContract(block: Buffer): { goal: string; contractHash: string } | undefined {
  const identity = landingIdentity(block);
  if (identity) return { goal: identity.goalId, contractHash: identity.contractHash };
}

export async function activeContracts(head: string, expected: ReadonlyMap<string, Trailers>,
  read: (id: string) => Promise<HistoryCommit>): Promise<Set<string>> {
  const landed = new Set<string>();
  if (!expected.size) return landed;
  const pending = [head];
  const seen = new Set(pending);
  const undone = new Set<string>();
  const branched = new Map<string, string>();
  let linear = true;
  for (const id of pending) {
    const { parents, tree, trailers } = await read(id);
    const fields = trailerFields(trailers);
    if (fields.has('rollback-of')) {
      const culprit = unique(fields, 'Rollback-Of');
      requireThat(culprit && parents.length === 1 && parents[0] === culprit, 'invalid Rollback-Of ancestry');
      const landing = await read(culprit);
      requireThat(landingContract(landing.trailers) && landing.parents.length === 1 && landing.tree !== tree &&
        (await read(landing.parents[0])).tree === tree, 'Rollback-Of did not restore the landing parent');
      undone.add(culprit);
    } else if (!undone.has(id)) {
      const goal = unique(fields, 'Goal-Id');
      const contract = goal && expected.get(goal);
      if (contract && matches(fields, contract)) {
        // After a merge another parent may still undo this exact commit.
        if (linear) landed.add(contract['Goal-Id']);
        else branched.set(id, contract['Goal-Id']);
        if (landed.size === expected.size) return landed;
      }
    }
    if (parents.length > 1) linear = false;
    for (const parent of parents) {
      if (seen.has(parent)) continue;
      requireThat(seen.size < 4096, 'history commit limit');
      seen.add(parent);
      pending.push(parent);
    }
  }
  for (const [id, goal] of branched) if (!undone.has(id)) landed.add(goal);
  return landed;
}

type TreeEntry = { mode: string; id: string };
export function rollbackBlobs(before: ReadonlyMap<string, TreeEntry>, after: ReadonlyMap<string, TreeEntry>,
  authorize: (path: string) => void): Set<string> {
  const blobs = new Set<string>();
  let changes = 0;
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(path);
    const next = after.get(path);
    const leaf = (entry?: TreeEntry) => entry && entry.mode !== '40000';
    if (!leaf(old) && !leaf(next) || old?.id === next?.id && old?.mode === next?.mode) continue;
    authorize(path);
    requireThat([old, next].every(entry => !entry || entry.mode === '100644' || entry.mode === '100755'),
      'rollback would change a nonregular entry');
    if (next) blobs.add(next.id);
    requireThat(++changes <= 256, 'rollback edit limit');
  }
  requireThat(changes, 'rollback would not restore any authorized files');
  return blobs;
}

// Shared by sync-remote and the supervised operator.
type Git = (args: string[], hook?: string) => Promise<Buffer>;

export async function publishVerified(git: Git, scratch: string, remote: string, ref: string, before: string, after: string) {
  if (!['refs/heads/main','refs/heads/maxxing/landings'].includes(ref) ||
      ![before,after].every(id => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) || before.length !== after.length)
    throw Error('Invalid publication pin');
  const changed = 'Maxxing: remote '+ref.slice(11)+' changed before push';
  // Check the advertisement used by this very push, even if a rewind would
  // still allow a fast-forward. Reject extra refs and never force.
  writeFileSync(join(scratch,'pre-push'), `#!/bin/sh
if ! read -r source source_oid destination destination_oid ||
   [ "$destination" != "${ref}" ] || [ "$destination_oid" != "${before}" ] ||
   [ "$source_oid" != "${after}" ] || read -r extra; then
  printf '%s\\n' '${changed}' >&2
  exit 1
fi
`, {mode:0o700,flag:'wx'});
  await git(['push','--porcelain','--no-follow-tags','--recurse-submodules=no',remote,after+':'+ref],scratch);
  const observed = await git(['ls-remote','--exit-code',remote,ref]);
  if (observed.toString() !== after+'\t'+ref+'\n') throw Error('Remote '+ref.slice(11)+' did not confirm the pushed tip');
}
