import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectStatus } from './status.ts';

test('engine rollback reopens a goal; human revert leaves it landed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-dashboard-'));
  const repo = join(root, 'checkout');
  const store = join(root, 'target.git');
  const manifest = join(root, 'queue.json');
  const state = join(root, 'unused-state');
  function git(...args: string[]): string {
    return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root, encoding: 'utf8', env: {
        PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
    }).trim();
  }
  try {
    git('init', '-q', '--template=', '--initial-branch=main', repo);
    git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'Baseline');
    writeFileSync(join(repo, 'status.txt'), 'landed\n');
    git('-C', repo, 'add', 'status.txt');
    git('-C', repo, 'commit', '-q', '-m', 'Land goal', '-m', 'Goal-Id: example');
    const landing = git('-C', repo, 'rev-parse', 'HEAD');
    git('clone', '--quiet', '--bare', '--template=', repo, store);
    writeFileSync(manifest, JSON.stringify({ goals: [{ id: 'example', title: 'Example' }] }));
    const status = () => collectStatus(repo, [{ store, state, manifest }]);

    assert.equal((await status()).runs[0].goals[0].state, 'landed');
    git('-C', repo, 'revert', '--no-edit', landing);
    assert.equal((await status()).landings[0].goal, 'example');

    const baselineTree = git('-C', repo, 'rev-parse', `${landing}^1^{tree}`);
    const rollback = git(`--git-dir=${store}`, 'commit-tree', baselineTree, '-p', landing, '-m', 'Restore baseline', '-m', `Rollback-Of: ${landing}`);
    git(`--git-dir=${store}`, 'update-ref', 'refs/heads/main', rollback, landing);
    const snapshot = await status();
    assert.equal(snapshot.runs[0].goals[0].state, 'ready');
    assert.deepEqual(snapshot.runs[0].landings, []);
  } finally {
    rmSync(root, { recursive: true });
  }
});
