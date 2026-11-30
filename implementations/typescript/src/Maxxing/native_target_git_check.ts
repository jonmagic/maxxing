import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { executable, gitIO } from './native_git.ts';
import type { GitIO } from './native_git.ts';
import type { TargetSettings } from './native_target.ts';
import { stageTargetWith } from './native_target_git.ts';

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
      let scratch = '', diffed = false;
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
        fstat(fd) {
          const stat = git.fstat(fd);
          return error === changedGroup ? { ...stat, gid: stat.gid + 1n } : stat;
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

export async function validateTargetGitFixture(): Promise<void> { await scenario(false); }
export async function runTargetGitFixture(): Promise<void> { await scenario(true); }
