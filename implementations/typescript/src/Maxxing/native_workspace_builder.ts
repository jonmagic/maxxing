import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand } from './native_command.ts';
import type { Route } from './native_contracts.ts';
import type { Edit } from './native_git.ts';
import { runCopilotWorkspaceBuilder } from './native_workspace_copilot.ts';

type Materialize = (store: string, commit: string, workspace: string) => Promise<void>;
type Builder = (workspace: string, privateDir: string, prompt: string, route: Route<'copilot'>) => Promise<void>;
type Entry = { mode: number; digest: string };
const maxWorkspaceBytes = 32 * 1024 * 1024;
const maxEntries = 32_768;
const maxEditBytes = 4 * 1024 * 1024;
const safeGit = {
  PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0',
};

async function localGit(cwd: string, ...args: string[]): Promise<void> {
  const result = await runCommand(['/usr/bin/git', '-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', ...args], {
    cwd, env: safeGit, timeoutMs: 30_000, maxOutputBytes: 32 * 1024,
  });
  if (result.termination !== 'exit' || result.code !== 0) throw new Error(`Workspace Git ${args[0]} failed (${result.termination}, ${result.code})`);
}

function snapshot(root: string) {
  const entries = new Map<string, Entry>();
  const pending = [''];
  let bytes = 0;
  let count = 0;
  while (pending.length) {
    const directory = pending.pop()!;
    for (const name of readdirSync(join(root, directory), { encoding: 'buffer' })) {
      const leaf = name.toString('utf8');
      if (!name.equals(Buffer.from(leaf)) || /[\u0000-\u001f\u007f\\]/.test(leaf)) throw new Error('Unsupported workspace path');
      const relative = directory ? `${directory}/${leaf}` : leaf;
      if (++count > maxEntries || relative.length > 1024) throw new Error('Workspace entry limit exceeded');
      const path = join(root, relative);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        if (leaf.toLowerCase() === '.git' || leaf.toLowerCase() === '.claude') throw new Error('Unexpected workspace metadata directory');
        pending.push(relative);
        continue;
      }
      if ((!stat.isFile() && !stat.isSymbolicLink()) || stat.nlink !== 1) throw new Error('Invalid workspace file type');
      if ((bytes += stat.size) > maxWorkspaceBytes) throw new Error('Workspace byte limit exceeded');
      const content = stat.isSymbolicLink() ? readlinkSync(path, { encoding: 'buffer' }) : readFileSync(path);
      entries.set(relative, { mode: stat.mode, digest: createHash('sha256').update(content).digest('hex') });
    }
  }
  return entries;
}

export async function collectWorkspaceEdits(options: {
  root: string;
  store: string;
  commit: string;
  repairTree?: string;
  editable: readonly string[];
  prompt: string;
  route: Route<'copilot'>;
  materialize: Materialize;
  builder?: Builder;
}): Promise<Edit[]> {
  const { root, store, commit, editable, prompt, route, materialize, builder = runCopilotWorkspaceBuilder } = options;
  const workspace = join(root, 'workspace');
  const admin = join(root, 'admin.git');
  const privateDir = join(root, 'session');
  await materialize(store, commit, workspace);
  mkdirSync(privateDir, { mode: 0o700 });
  await localGit(workspace, 'init', '--quiet', '--template=', '--separate-git-dir', admin);
  writeFileSync(join(workspace, '.git'), 'gitdir: ../admin.git\n');
  await localGit(workspace, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', store, commit);
  await localGit(workspace, 'update-ref', '--no-deref', 'HEAD', commit);
  await localGit(workspace, 'read-tree', commit);
  const before = snapshot(workspace);
  if (options.repairTree) {
    // Keep the original index and compare both the repair input and final edits
    // to the pinned baseline, never to the rejected tree.
    const baseline = join(root, 'baseline');
    renameSync(workspace, baseline);
    await materialize(store, options.repairTree, workspace);
    renameSync(join(baseline, '.git'), join(workspace, '.git'));
    changedFiles(workspace, before, editable);
  }
  await builder(workspace, privateDir, prompt, route);
  return changedFiles(workspace, before, editable);
}

function changedFiles(workspace: string, before: Map<string, Entry>, editable: readonly string[]): Edit[] {
  const after = snapshot(workspace);
  const allowed = new Set(editable);
  const edits: Edit[] = [];
  const token = process.env.COPILOT_GITHUB_TOKEN;
  let bytes = 0;
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(path);
    const next = after.get(path);
    if (old?.mode === next?.mode && old?.digest === next?.digest) continue;
    if (!allowed.has(path) || path.split('/').some(part => /^\.git$|^\.claude$/i.test(part))) {
      throw new Error(`Workspace builder changed protected path: ${JSON.stringify(path)}`);
    }
    if (old && (old.mode & 0o170000) !== 0o100000 ||
        next && ((next.mode & 0o170000) !== 0o100000 ||
          (next.mode & 0o111) !== (old ? old.mode & 0o111 : 0))) {
      throw new Error(`Workspace builder changed type or executable mode: ${JSON.stringify(path)}`);
    }
    const content = next ? readFileSync(join(workspace, path)) : null;
    if ((bytes += content?.length ?? 0) > maxEditBytes) throw new Error('Workspace edit byte limit exceeded');
    if (token && content?.includes(token)) throw new Error('Workspace builder wrote a provider credential');
    edits.push({ path, content });
  }
  if (edits.length === 0) throw new Error('Workspace builder made no edits');
  return edits;
}
