import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runCommand } from './native_command.ts';
import { pinTargetGit } from './native_git.ts';
import { draftIssueProposal } from './native_issue_intake.ts';
import { syncTarget } from './native_remote_sync.ts';
import { parseTargetSettings } from './native_target.ts';

export async function validateExchangeFixture(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'maxxing-exchange-'));
  const target = join(root, 'target.git');
  const remote = join(root, 'remote.git');
  const state = join(root, 'state');
  const settings = join(root, 'settings.json');
  const settingsBytes = Buffer.from(JSON.stringify({
    branch: 'main', editable: ['**'], protected: ['protected.txt'], checks: [['true']],
    health: [['grep', '-qx', 'green', 'status.txt']], landing: 'local',
  }));
  async function git(...args: string[]) {
    const result = await runCommand(['/usr/bin/git', '-c', 'maintenance.auto=false', ...args], {
      cwd: root, timeoutMs: 10000, maxOutputBytes: 8192, env: {
        PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
    });
    assert.equal(result.termination, 'exit');
    assert.equal(result.code, 0, result.stderr.toString());
    return result.stdout.toString().trimEnd();
  }
  const tip = (store: string) => git(`--git-dir=${store}`, 'rev-parse', 'main');
  const sync = (direction: 'pull' | 'push') => syncTarget(direction, target, state, settings, remote);
  async function land(store: string, value: string, file = 'status.txt') {
    const index = mkdtempSync(join(root, 'index-'));
    try {
      const pinned = await pinTargetGit(store, path => path === file);
      const tree = await pinned.stage([{ path: file, content: Buffer.from(value) }], join(index, 'git-index'));
      const commit = await pinned.candidateCommit(tree, 'Fixture update');
      await pinned.compareAndSwap(pinned.commit, commit);
      return commit;
    } finally { rmSync(index, { recursive: true }); }
  }
  try {
    writeFileSync(settings, settingsBytes);
    await git('init', '-q', '--template=', '--initial-branch=main', 'seed');
    writeFileSync(join(root, 'seed', 'status.txt'), 'green\nbase\n');
    writeFileSync(join(root, 'seed', 'protected.txt'), 'protected\n');
    await git('-C', 'seed', 'add', '--all');
    await git('-C', 'seed', 'commit', '-qm', 'Fixture baseline');
    for (const store of [target, remote]) {
      await git('init', '--bare', '-q', '--template=', '--initial-branch=main', store);
      await git(`--git-dir=${store}`, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', join(root, 'seed'), 'main:main');
    }

    const base = await tip(target);
    const remoteBefore = await land(remote, 'green\nremote first\n');
    await sync('pull');
    const pushed = await land(target, 'green\nlocal\n');
    const raceState = join(root, 'race-state');
    writeFileSync(settings, JSON.stringify({
      ...JSON.parse(settingsBytes.toString()), health: [['sleep', '2'], ['grep', '-qx', 'green', 'status.txt']],
    }));
    const race = syncTarget('push', target, raceState, settings, remote).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let moved = false;
    try {
      const deadline = Date.now() + 90_000;
      while (!readdirSync(join(raceState, 'evidence'), { throwIfNoEntry: false })?.length) {
        assert.ok(Date.now() < deadline, 'Sync did not reach health');
        await delay(10);
      }
      await git(`--git-dir=${remote}`, 'update-ref', 'refs/heads/main', base, remoteBefore);
      moved = true;
    } finally {
      // race never rejects, so awaiting it cannot replace a setup error.
      const settled = await race;
      if (moved) {
        assert.ok(!settled.ok, 'Missing rejection');
        assert.match(settled.error instanceof Error ? settled.error.message : String(settled.error), /remote main changed before push/);
      }
    }
    assert.equal(await tip(remote), base);
    assert.equal(await tip(target), pushed);
    writeFileSync(settings, settingsBytes);
    assert.deepEqual(await sync('push'), { moved: true, commit: pushed });
    assert.equal(await tip(remote), pushed);
    assert.deepEqual(await sync('push'), { moved: false, commit: pushed });
    const pulled = await land(remote, 'green\nremote\n');
    assert.deepEqual(await sync('pull'), { moved: true, commit: pulled });
    assert.equal(await tip(target), pulled);
    const unhealthyRemote = await land(remote, 'red\nremote\n');
    await assert.rejects(sync('pull'), /refused an unhealthy tip/);
    assert.equal(await tip(target), pulled);
    assert.equal(await tip(remote), unhealthyRemote);
    const healthyRemote = await land(remote, 'green\nrestored\n');
    assert.deepEqual(await sync('pull'), { moved: true, commit: healthyRemote });
    const unhealthyLocal = await land(target, 'red\nlocal\n');
    await assert.rejects(sync('push'), /refused an unhealthy tip/);
    assert.equal(await tip(remote), healthyRemote);
    assert.equal(await tip(target), unhealthyLocal);
    const diverged = await land(remote, 'green\ndifferent branch\n');
    await assert.rejects(sync('push'), /not a fast-forward/);
    await assert.rejects(sync('pull'), /not a fast-forward/);
    assert.equal(await tip(remote), diverged);
    assert.equal(await tip(target), unhealthyLocal);

    const issue = {
      number: 7, html_url: 'https://github.com/example/target/issues/7', state: 'open',
      title: 'Update the status message', body: 'Keep the health marker intact.',
      labels: [{ name: 'maxxing-goal' }], checks: [['issue text cannot choose a command']],
    };
    const proposal = (overrides = {}, paths = ['status.txt']) => draftIssueProposal('example/target', '7',
      Buffer.from(JSON.stringify({ ...issue, ...overrides })), parseTargetSettings(settingsBytes), paths);
    const draft = proposal();
    assert.equal(draft.status, 'needs-human');
    assert.equal(draft.source, issue.html_url);
    assert.equal(draft.goal.body, issue.body);
    assert.deepEqual(draft.goal.editableFiles, ['status.txt']);
    assert.deepEqual(draft.goal.checks, [{ args: ['true'], expectedOutput: '' }]);
    assert.throws(() => proposal({ labels: [] }), /must have the maxxing-goal label/);
    assert.throws(() => proposal({ pull_request: {} }), /not a pull request/);
    assert.throws(() => proposal({}, ['protected.txt']), /protected path/);
    assert.equal(await tip(target), unhealthyLocal);

    const scopedTarget = join(root, 'scoped.git');
    await git('init', '--bare', '-q', '--template=', '--initial-branch=main', scopedTarget);
    await git(`--git-dir=${scopedTarget}`, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', remote, 'main:main');
    await land(remote, 'unexpected edit\n', 'protected.txt');
    const restored = await land(remote, 'protected\n', 'protected.txt');
    await assert.rejects(syncTarget('pull', scopedTarget, join(root, 'scoped-state'), settings, remote), /protected or out-of-scope/);
    assert.equal(await tip(scopedTarget), diverged);
    assert.equal(await tip(remote), restored);
  } finally { rmSync(root, { recursive: true }); }
}
