import { mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pinTargetGit } from './native_git.ts';
import type { Edit, GitIO } from './native_git.ts';
import { pathAllowed } from './native_target.ts';
import type { TargetSettings } from './native_target.ts';

type Scratch = Readonly<{ create: () => string; remove: (path: string) => void }>;

const scratch: Scratch = {
  create: () => mkdtempSync(join(realpathSync.native(tmpdir()), 'maxxing-target-')),
  remove: rmdirSync,
};

export async function stageTargetWith(store: string, settings: TargetSettings, edits: readonly Edit[], temporary: Scratch, io?: GitIO): Promise<Readonly<{ tree: string; diff: Buffer }>> {
  const pinned = await pinTargetGit(store, path => pathAllowed(settings, path), io);
  const directory = temporary.create();
  try {
    const tree = await pinned.stage(edits, join(directory, 'index'));
    return { tree, diff: await pinned.diff(tree) };
  } finally {
    temporary.remove(directory);
  }
}

export async function stageTarget(store: string, settings: TargetSettings, edits: readonly Edit[]): Promise<Readonly<{ tree: string; diff: Buffer }>> {
  return stageTargetWith(store, settings, edits, scratch);
}
