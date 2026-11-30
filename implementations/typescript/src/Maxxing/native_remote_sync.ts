import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runCommand, type CommandResult } from './native_command.ts';
import { executable, pinTargetGit } from './native_git.ts';
import { withQueueState } from './native_state.ts';
import { parseTargetSettings, pathAllowed } from './native_target.ts';
import { checkTargetStoragePaths } from './native_target_manifest.ts';
import { checkTargetTipHealth, readTargetDocument } from './native_target_queue.ts';

type Direction = 'pull' | 'push';
const ref = 'refs/heads/main';
const fetchFlags = ['--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules'];
const decoder = new TextDecoder('utf-8', { fatal: true });
const pushPinFailure = 'Maxxing: remote main changed before push';
// Git gives this engine-owned hook the advertised ref it will use as the expected old value.
const pushPinHook = `#!/bin/sh
if ! read -r source source_oid destination destination_oid ||
   [ "$destination" != refs/heads/main ] ||
   [ "$destination_oid" != "$MAXXING_SYNC_PUSH_BASE" ] ||
   read -r extra; then
  printf '%s\\n' '${pushPinFailure}' >&2
  exit 1
fi
`;

function demand(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function contains(root: string, child: string): boolean {
  const path = relative(root, child);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function succeeded(result: CommandResult, operation: string): Buffer {
  demand(result.termination === 'exit' && result.code === 0 && result.signal === null,
    `Git sync ${operation} failed (${result.termination}, ${result.code ?? result.signal ?? 'no status'})`);
  return result.stdout;
}

function remoteKind(remote: string): 'file' | 'https' {
  if (/^https:\/\/github\.com\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.exec(remote)?.[0] === remote) return 'https';
  demand(isAbsolute(remote) && resolve(remote) === remote && realpathSync.native(remote) === remote,
    'Sync remote must be a canonical local bare repository or https://github.com/OWNER/REPO.git');
  return 'file';
}

export async function syncTarget(direction: Direction, repository: string, state: string, settingsPath: string, remote: string) {
  const store = realpathSync.native(resolve(repository));
  const stateDir = checkTargetStoragePaths(store, state);
  const settings = parseTargetSettings(readTargetDocument(settingsPath));
  demand(settings.branch === 'main' && settings.landing === 'local', 'Sync requires a local main target');
  const kind = remoteKind(remote);
  const scope = (path: string) => pathAllowed(settings, path);
  if (kind === 'file') {
    demand(!contains(remote, store) && !contains(store, remote) && !contains(remote, stateDir) && !contains(stateDir, remote),
      'Sync remote overlaps the target or state directory');
  }
  const parent = realpathSync.native(tmpdir());
  demand(!contains(store, parent) && !contains(stateDir, parent) && (kind === 'https' || !contains(remote, parent)),
    'Sync temporary directory overlaps protected storage');
  const scratch = mkdtempSync(join(parent, 'maxxing-sync-'));
  try {
    return await withQueueState(stateDir, async state => {
      const local = await pinTargetGit(store, scope);
      if (kind === 'file') await pinTargetGit(remote, scope);
      const probe = join(scratch, 'exchange.git');
      const env: Record<string, string> = {
        HOME: scratch, XDG_CONFIG_HOME: scratch, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
      };
      const token = kind === 'https' ? process.env.MAXXING_SYNC_GITHUB_TOKEN : undefined;
      function git(repo: string | null, args: readonly string[], protocol: 'file' | 'https' = 'file', stdin?: Buffer, pushBase?: string) {
        const auth = protocol === 'https' && token ? {
          ...env, GH_TOKEN: token, GH_HOST: 'github.com', GH_CONFIG_DIR: scratch, GH_NO_UPDATE_NOTIFIER: '1',
        } : env;
        const helper = protocol === 'https' && token ? '-c' : undefined;
        return runCommand([executable, '--no-replace-objects',
          '-c', `core.hooksPath=${pushBase ? scratch : '/dev/null'}`, '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
          '-c', 'transfer.fsckObjects=true', '-c', 'http.followRedirects=false', '-c', 'credential.helper=',
          ...(helper ? [helper, 'credential.helper=!gh auth git-credential'] : []),
          ...(repo ? [`--git-dir=${repo}`] : []), ...args], {
          cwd: scratch, env: { ...auth, GIT_ALLOW_PROTOCOL: protocol, ...(pushBase ? { MAXXING_SYNC_PUSH_BASE: pushBase } : {}) },
          stdin, timeoutMs: 120_000, maxOutputBytes: 1024 * 1024,
        });
      }
      succeeded(await git(null, ['init', '--bare', '--quiet', '--template=', '--initial-branch=main', probe]), 'init');
      succeeded(await git(probe, ['fetch', ...fetchFlags, remote, `${ref}:${ref}`], kind), 'remote fetch');
      const incoming = await pinTargetGit(probe, scope);
      if (incoming.commit === local.commit) return { moved: false, commit: local.commit };
      succeeded(await git(probe, ['fetch', ...fetchFlags, store, local.commit]), 'local fetch');
      const before = direction === 'pull' ? local : incoming;
      const after = direction === 'pull' ? incoming : local;
      const ancestry = await git(probe, ['merge-base', '--is-ancestor', before.commit, after.commit]);
      demand(!(ancestry.termination === 'exit' && ancestry.code === 1), `Git ${direction} is not a fast-forward`);
      succeeded(ancestry, 'ancestry');
      const diffPaths = ['-r', '-z', '--no-renames', '--name-only'];
      function checkPaths(bytes: Buffer) {
        const paths = decoder.decode(bytes).split('\0');
        demand(paths.pop() === '' && paths.every(scope), 'Git sync would change a protected or out-of-scope path');
      }
      checkPaths(succeeded(await git(probe, ['diff-tree', ...diffPaths, before.commit, after.commit, '--']), 'tip path comparison'));
      const commits = succeeded(await git(probe, ['rev-list', `${before.commit}..${after.commit}`, '--']), 'incoming history');
      checkPaths(succeeded(await git(probe, ['diff-tree', '--stdin', '--root', '-m', '--no-commit-id', ...diffPaths],
        'file', commits), 'history path comparison'));
      const healthy = await checkTargetTipHealth(probe, stateDir, settings, after.tree, state.newAttempt(), direction);
      demand(healthy, `Git ${direction} refused an unhealthy tip; no ref was changed`);
      if (direction === 'pull') {
        succeeded(await git(store, ['fetch', ...fetchFlags, probe, after.commit]), 'verified object import');
        await local.fastForward(after.commit, after.tree);
      } else {
        demand((await pinTargetGit(store, scope)).commit === local.commit, 'Local main changed before push');
        writeFileSync(join(scratch, 'pre-push'), pushPinHook, { mode: 0o700, flag: 'wx' });
        const push = await git(probe, ['push', '--porcelain', '--no-follow-tags', remote, `${after.commit}:${ref}`],
          kind, undefined, before.commit);
        demand(!push.stderr.toString('utf8').split('\n').includes(pushPinFailure), pushPinFailure);
        succeeded(push, 'push');
        const observed = succeeded(await git(probe, ['ls-remote', '--exit-code', remote, ref], kind), 'push verification');
        demand(observed.toString('utf8') === `${after.commit}\t${ref}\n`, 'Remote main did not confirm the pushed tip');
      }
      return { moved: true, commit: after.commit };
    });
  } finally {
    rmSync(scratch, { recursive: true });
  }
}
