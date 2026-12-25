import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { executable, gitIO, pinTargetGit } from './native_git.ts';
import type { GitIO } from './native_git.ts';
import type { TargetSettings } from './native_target.ts';
import { stageTargetWith } from './native_target_git.ts';
import { activeContracts, type HistoryCommit } from './native_git_history.ts';

export function targetGitFixturePlan(directory: string): Readonly<{ store: string; initArgs: readonly string[]; cleanupPath: string }> {
  const store = join(directory, 'target.git');
  return { store, initArgs: ['init', '--bare', '--object-format=sha1', store], cleanupPath: directory };
}

const ref = 'refs/heads/main';
const b = Buffer.from;
const empty = b('');
const content = b([255, 10]);
const path = 'notes.txt';
const hash = (kind: string, data: Buffer) => createHash('sha1').update(`${kind} ${data.length}\0`).update(data).digest('hex');
const base = hash('tree', empty);
const body = b(`tree ${base}\nauthor A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\nbase\n`);
const commit = hash('commit', body);
const blob = hash('blob', content);
const record = Buffer.concat([b(`100644 ${path}\0`), b(blob, 'hex')]);
const tree = hash('tree', record);
const diffArgs = ['diff-tree', '-r', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--no-commit-id', '--src-prefix=a/', '--dst-prefix=b/', '--diff-algorithm=myers'];
const patch = Buffer.concat([b(`diff --git a/${path} b/${path}\nnew file mode 100644\nindex ${'0'.repeat(40)}..${blob}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+`), content]);

function memory(store: string, fs: Map<string, Buffer | null>): GitIO {
  for (const p of ['', 'objects', 'refs', 'refs/heads']) fs.set(join(store, p), null);
  fs.set(join(store, 'HEAD'), b(`ref: ${ref}\n`));
  fs.set(join(store, ref), b(commit + '\n'));
  fs.set(join(store, 'config'), b('[core]\nrepositoryformatversion=0\nbare=true\n'));
  let fd = '';
  const stat: GitIO['stat'] = p => {
    const data = fs.get(p);
    assert.notEqual(data, undefined);
    return {
      dev: 1n, ino: 1n, uid: 1n, gid: 1n, nlink: 1n, mtimeNs: 0n, ctimeNs: 0n,
      mode: data ? 0o100600n : 0o40700n, size: BigInt(data?.length ?? 0),
      isFile: () => !!data, isDirectory: () => data === null,
    };
  };
  const objects = new Map([[commit, body], [base, empty], [blob, content], [tree, record]]);
  const replies: Record<string, Buffer> = {
    config: b('core.repositoryformatversion\n0\0core.bare\ntrue\0'),
    'read-tree': empty, 'update-index': empty, 'hash-object': b(blob + '\n'),
    'write-tree': b(tree + '\n'), 'diff-tree': patch,
  };
  return {
    owner: () => 1n, realpath: p => p, stat, fstat: () => stat(fd), exists: p => fs.has(p),
    openSync(p, flags) { fd = p; if (flags === 'wx') fs.set(p, empty); return 1; },
    closeSync() {},
    readSync: (_, out, at, n) => fs.get(fd)!.copy(out, at, at, at + n),
    writeFileSync(_, data) { fs.set(fd, data); },
    unlinkSync(p) { assert.ok(fs.delete(p)); },
    openDirectory(p) {
      const children = [...fs.keys()].filter(n => dirname(n) === p);
      return { readSync: () => children.length ? { name: basename(children.shift()!) } : null, closeSync() {} };
    },
    async runCommand(argv, options) {
      const config = argv[2] === 'config';
      if (!config) assert.equal(argv[2], `--git-dir=${store}`);
      const [cmd, , id] = argv.slice(config ? 2 : argv.lastIndexOf('-c') + 2);
      if (cmd === 'update-index') assert.deepEqual(options?.stdin, b(`100644 ${blob}\t${path}\0`));
      const stdout = cmd === 'cat-file' ? objects.get(id) : replies[cmd];
      assert.ok(stdout, argv.join(' '));
      return { stdout, stderr: empty, code: 0, signal: null, termination: 'exit' };
    },
  };
}

async function scenario(live: boolean): Promise<void> {
  const dir = live ? mkdtempSync(join(gitIO.realpath(tmpdir()), 'target-')) : '/memory';
  const { store, initArgs, cleanupPath } = targetGitFixturePlan(dir);
  const fs = new Map<string, Buffer | null>([[dir, null]]);
  const git = live ? gitIO : memory(store, fs);
  const fail = new Error('write-tree failure');
  const denied = /protected or out-of-scope edit path/;
  const settings = { editable: [path, 'private.txt'], protected: ['private.txt'] } as TargetSettings;
  function remove(p: string): void {
    if (!live) {
      for (const key of fs.keys()) if (key === p || key.startsWith(p + '/')) fs.delete(key);
    } else if (p === dir) rmSync(p, { recursive: true });
    else rmdirSync(p);
  }
  try {
    assert.equal(store, dir + '/target.git');
    assert.deepEqual(initArgs, ['init', '--bare', '--object-format=sha1', store]);
    assert.equal(cleanupPath, dir);
    if (live) {
      const hashArgs = ['-w', '--stdin'];
      for (const [args, stdin] of [
        [initArgs], [['symbolic-ref', 'HEAD', ref]], [['hash-object', '-t', 'tree', ...hashArgs], empty],
        [['hash-object', '-t', 'commit', ...hashArgs], body], [['update-ref', ref, commit]],
      ] as const) {
        const prefix = args === initArgs ? [] : [`--git-dir=${store}`];
        const r = await git.runCommand([executable, '--no-replace-objects', ...prefix, ...args], {
          cwd: dir, stdin, timeoutMs: 10000, maxOutputBytes: 65536,
          env: { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TEMPLATE_DIR: '', GIT_ALLOW_PROTOCOL: '' },
        });
        assert.ok(r.termination === 'exit' && r.code === 0, r.stderr.toString());
      }
    }
    const changedGroup = /changed file: .*\/refs\/heads\/main$/;
    for (const [extra, error] of [['', null], ['private.txt', denied], ['outside.txt', denied], ['', fail], ['', changedGroup]] as const) {
      const edits = (extra ? [path, extra] : [path]).map(path => ({ path, content }));
      let opened = '', scratch = '', diffed = false;
      const result = stageTargetWith(store, settings, edits, {
        create() {
          scratch = join(dir, 'index-');
          if (live) scratch = mkdtempSync(scratch);
          else fs.set(scratch, null);
          return scratch;
        },
        remove(p) {
          assert.ok(!git.exists(join(p, 'index')));
          remove(p);
        },
      }, {
        ...git,
        openSync(path, flags, mode) { opened = path; return git.openSync(path, flags, mode); },
        fstat(fd) {
          const stat = git.fstat(fd);
          return error === changedGroup && opened === join(store, ref) ? { ...stat, gid: stat.gid + 1n } : stat;
        },
        async runCommand(argv, options) {
          if (error === fail && argv.includes('write-tree')) throw fail;
          if (argv.includes('diff-tree')) {
            assert.deepEqual(argv.slice(-16), [...diffArgs, commit, tree, '--']);
            diffed = true;
          }
          return git.runCommand(argv, options);
        },
      });
      if (error) await assert.rejects(result, error);
      else {
        const staged = await result;
        assert.match(staged.tree, /^[0-9a-f]{40}$/);
        assert.deepEqual(staged, { tree, diff: patch });
      }
      assert.equal(diffed, !error);
      if (error === changedGroup) assert.equal(scratch, '');
      else assert.ok(scratch && !git.exists(scratch));
    }
    if (live) {
      const run = async (...args: string[]) => {
        const result = await git.runCommand([executable, `--git-dir=${store}`, ...args], {
          cwd: dir, timeoutMs: 10000, maxOutputBytes: 65536,
          env: { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
        });
        assert.equal(result.code, 0, result.stderr.toString());
        return result.stdout.toString().trim();
      };
      const updated = await run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        'commit-tree', tree, '-p', commit, '-m', 'File to delete');
      await run('update-ref', ref, updated, commit);
      const temporary = {
        create: () => mkdtempSync(join(dir, 'delete-')),
        remove: rmdirSync,
      };
      for (const forbidden of ['private.txt', 'outside.txt']) {
        await assert.rejects(stageTargetWith(store, settings, [{ path: forbidden, content: null }], temporary), denied);
      }
      const deleted = await stageTargetWith(store, settings, [{ path, content: null }], temporary);
      assert.equal(deleted.tree, base);
      assert.match(deleted.diff.toString(), /deleted file mode 100644/);
      assert.match(deleted.diff.toString(), /\+\+\+ \/dev\/null/);
      assert.equal(await run('rev-parse', ref), updated);
    }
  } finally {
    remove(cleanupPath);
    assert.ok(!git.exists(dir));
  }
}

async function completedHistoryCacheScenario(): Promise<void> {
  const store = '/memory/history.git';
  const fs = new Map<string, Buffer | null>([['/memory', null]]);
  for (const p of ['', 'objects', 'refs', 'refs/heads']) fs.set(join(store, p), null);
  const g1Hash = '1'.repeat(64);
  const g2Hash = '2'.repeat(64);
  const missing1 = { 'Goal-Id': 'missing-1', 'Ambition-Id': 'amb', 'Contract-Hash': '3'.repeat(64) };
  const missing2 = { 'Goal-Id': 'missing-2', 'Ambition-Id': 'amb', 'Contract-Hash': '4'.repeat(64) };
  const g1 = { 'Goal-Id': 'goal-1', 'Ambition-Id': 'amb', 'Contract-Hash': g1Hash };
  const g2 = { 'Goal-Id': 'goal-2', 'Ambition-Id': 'amb', 'Contract-Hash': g2Hash };
  const g1Trailers = b(`Goal-Id: goal-1\nAmbition-Id: amb\nContract-Hash: ${g1Hash}\n`);
  const g2Trailers = b(`Goal-Id: goal-2\nAmbition-Id: amb\nContract-Hash: ${g2Hash}\n`);
  const c1Message = b('base\n');
  const c2Message = Buffer.concat([b('Apply goal-1\n\n'), g1Trailers]);
  const c3Message = Buffer.concat([b('Apply goal-2\n\n'), g2Trailers]);
  const c1Body = Buffer.concat([b(`tree ${base}\nauthor A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\n`), c1Message]);
  const c1 = hash('commit', c1Body);
  const c2Body = Buffer.concat([b(`tree ${base}\nparent ${c1}\nauthor A <a@b> 2 +0000\ncommitter A <a@b> 2 +0000\n\n`), c2Message]);
  const c2 = hash('commit', c2Body);
  const c3Body = Buffer.concat([b(`tree ${base}\nparent ${c2}\nauthor A <a@b> 3 +0000\ncommitter A <a@b> 3 +0000\n\n`), c3Message]);
  const c3 = hash('commit', c3Body);
  fs.set(join(store, 'HEAD'), b(`ref: ${ref}\n`));
  fs.set(join(store, ref), b(c3 + '\n'));
  fs.set(join(store, 'config'), b('[core]\nrepositoryformatversion=0\nbare=true\n'));
  const objects = new Map<string, Buffer>([[base, empty], [c1, c1Body], [c2, c2Body], [c3, c3Body]]);
  const trailerBlocks = new Map<string, Buffer>([
    [c1Message.toString(), empty],
    [c2Message.toString(), g1Trailers],
    [c3Message.toString(), g2Trailers],
  ]);
  let fd = '';
  let mtimeNs = 0n;
  let commitReads = 0;
  let trailerReads = 0;
  let storeOpens = 0, configReads = 0;
  let tamperOnStoreOpen: number | undefined;
  let tamperOnCommitId: string | undefined;
  const stat: GitIO['stat'] = p => {
    const data = fs.get(p);
    assert.notEqual(data, undefined);
    return {
      dev: 1n, ino: 1n, uid: 1n, gid: 1n, nlink: 1n,
      mtimeNs: p === join(store, 'HEAD') ? mtimeNs : 0n,
      ctimeNs: 0n,
      mode: data ? 0o100600n : 0o40700n, size: BigInt(data?.length ?? 0),
      isFile: () => !!data, isDirectory: () => data === null,
    };
  };
  const io: GitIO = {
    owner: () => 1n, realpath: p => p, stat, fstat: () => stat(fd), exists: p => fs.has(p),
    openSync(p, flags) { fd = p; if (flags === 'wx') fs.set(p, empty); return 1; },
    closeSync() {},
    readSync: (_, out, at, n) => fs.get(fd)!.copy(out, at, at, at + n),
    writeFileSync(_, data) { fs.set(fd, data); },
    unlinkSync(p) { assert.ok(fs.delete(p)); },
    openDirectory(p) {
      if (p === store && ++storeOpens === tamperOnStoreOpen) mtimeNs += 1n;
      const children = [...fs.keys()].filter(n => dirname(n) === p);
      return { readSync: () => children.length ? { name: basename(children.shift()!) } : null, closeSync() {} };
    },
    async runCommand(argv, options) {
      const config = argv[2] === 'config';
      if (!config) assert.equal(argv[2], `--git-dir=${store}`);
      const [cmd, kind, id] = argv.slice(config ? 2 : argv.lastIndexOf('-c') + 2);
      if (cmd === 'config') {
        configReads++;
        if (options?.stdin?.includes('bare=no')) return { stdout: b('core.bare\nno\0'), stderr: empty, code: 0, signal: null, termination: 'exit' };
        return { stdout: b('core.repositoryformatversion\n0\0core.bare\ntrue\0'), stderr: empty, code: 0, signal: null, termination: 'exit' };
      }
      if (cmd === 'cat-file') {
        if (kind === 'commit') {
          commitReads += 1;
          if (id === tamperOnCommitId) {
            tamperOnCommitId = undefined;
            mtimeNs += 1n;
          }
        }
        const stdout = objects.get(id);
        assert.ok(stdout, argv.join(' '));
        return { stdout, stderr: empty, code: 0, signal: null, termination: 'exit' };
      }
      if (cmd === 'interpret-trailers') {
        trailerReads += 1;
        const stdout = trailerBlocks.get(options?.stdin?.toString() ?? '');
        assert.notEqual(stdout, undefined, argv.join(' '));
        return { stdout: stdout!, stderr: empty, code: 0, signal: null, termination: 'exit' };
      }
      assert.fail(`unexpected command: ${argv.join(' ')}`);
    },
  };

  const pinned = await pinTargetGit(store, () => true, io);
  commitReads = 0;
  trailerReads = 0;

  // Each gate scans twice. An uncached walk needs only the entry and exit gates.
  storeOpens = 0;
  assert.equal(await pinned.completed(missing1), false);
  assert.equal(storeOpens, 4);
  assert.equal(commitReads, 3);
  assert.equal(trailerReads, 3);

  await pinned.revalidate();
  assert.equal(configReads, 1);
  const configFile = join(store, 'config');
  const prior = fs.get(configFile)!;
  fs.set(configFile, b('[core]\nbare=no\n'));
  await assert.rejects(pinned.revalidate(), /unsafe local Git configuration/);
  assert.equal(configReads, 2);
  fs.set(configFile, prior);
  // Second unlanded call for different trailers reuses cached commit reads with zero subprocess reads.
  commitReads = 0;
  trailerReads = 0;
  assert.equal(await pinned.completed(missing2), false);
  assert.equal(commitReads, 0);
  assert.equal(trailerReads, 0);

  // Landed trailers on both tip and ancestor still resolve accurately from cache.
  assert.equal(await pinned.completed(g1), true);
  assert.equal(await pinned.completed(g2), true);
  assert.deepEqual([...await pinned.completedGoals([g1, missing1, g2])], ['goal-2', 'goal-1']);
  assert.deepEqual([...await pinned.completedGoals([g1, { ...g2, 'Contract-Hash': g1Hash }])], ['goal-1']);
  await assert.rejects(pinned.completedGoals([g1, g1]), /duplicate goal/);
  assert.equal(commitReads, 0);
  assert.equal(trailerReads, 0);

  // Tampering between entry gate and exit unchanged(snapshot) is still caught on a cached call.
  storeOpens = 0;
  tamperOnStoreOpen = 3;
  await assert.rejects(pinned.completed(missing1), /repository changed during verified read/);
  assert.equal(commitReads, 0);
  assert.equal(trailerReads, 0);
  tamperOnStoreOpen = undefined;

  await assert.rejects(pinned.revalidate(), { category: 'superseded' });
  // After snapshot changed (mtimeNs was bumped above), cache resets and re-verifies all commits.
  commitReads = 0;
  trailerReads = 0;
  assert.equal(await pinned.completed(missing1), false);
  assert.equal(commitReads, 3);
  assert.equal(trailerReads, 3);

  // Subsequent call under the new snapshot reuses the refreshed cache.
  commitReads = 0;
  trailerReads = 0;
  assert.equal(await pinned.completed(missing2), false);
  assert.equal(commitReads, 0);
  assert.equal(trailerReads, 0);

  // Tampering during a cache miss rejects and does not cache the unverified commit.
  mtimeNs += 1n;
  commitReads = 0;
  trailerReads = 0;
  assert.equal(await pinned.completed(g2), true);
  assert.equal(commitReads, 1);
  assert.equal(trailerReads, 1);
  commitReads = 0;
  trailerReads = 0;
  tamperOnCommitId = c2;
  await assert.rejects(pinned.completed(missing1), /repository changed during verified read/);
  assert.equal(commitReads, 1);
  assert.equal(trailerReads, 0);

  // Even restoring the original fixture timestamp must not resurrect a partial walk.
  mtimeNs -= 1n;
  commitReads = trailerReads = storeOpens = 0;
  tamperOnStoreOpen = 3;
  await assert.rejects(pinned.completed(missing1), /repository changed during verified read/);
  assert.equal(commitReads, 3);
  assert.equal(trailerReads, 3);
  tamperOnStoreOpen = undefined;
  mtimeNs -= 1n;

  // A failed final gate invalidates every entry accumulated during the walk.
  commitReads = 0;
  trailerReads = 0;
  assert.equal(await pinned.completed(g1), true);
  assert.equal(commitReads, 2);
  assert.equal(trailerReads, 2);
}

async function checkRollbackOrder(): Promise<void> {
  const goal = (id: string) => ({ 'Goal-Id': id, 'Ambition-Id': 'amb', 'Contract-Hash': '1'.repeat(64) });
  const trailers = (id: string) => b(`Goal-Id: ${id}\nAmbition-Id: amb\nContract-Hash: ${'1'.repeat(64)}\nAttempt-Id: trial\n`);
  const commits: Record<string, HistoryCommit> = {
    merge: { parents: ['bad', 'undo'], tree: 'base', trailers: empty },
    bad: { parents: ['good'], tree: 'broken', trailers: trailers('repaired') },
    undo: { parents: ['bad'], tree: 'base', trailers: b('Rollback-Of: bad\n') },
    good: { parents: ['earlier'], tree: 'base', trailers: trailers('other') },
    earlier: { parents: [], tree: 'old', trailers: trailers('repaired') },
  };
  const expected = new Map(['repaired', 'other'].map(id => [id, goal(id)]));
  const read = async (id: string) => commits[id];
  assert.deepEqual([...await activeContracts('merge', expected, read)], ['other', 'repaired']);
  commits.earlier.trailers = empty;
  assert.deepEqual([...await activeContracts('merge', expected, read)], ['other']);
  commits.undo.tree = 'unrelated';
  await assert.rejects(activeContracts('merge', expected, read), /did not restore/);
}

export async function validateTargetGitFixture(): Promise<void> {
  await scenario(false);
  await completedHistoryCacheScenario();
  await checkRollbackOrder();
}
export async function runTargetGitFixture(): Promise<void> { await scenario(true); }
