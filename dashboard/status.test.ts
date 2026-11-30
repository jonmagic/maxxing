import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { recordFailure } from '../implementations/typescript/src/Maxxing/native_loop.ts';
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

    mkdirSync(state);
    const reason = `Repair stalled: candidate repeats an earlier rejection at ${homedir()}\n<script>alert(1)</script> ` + 'x'.repeat(500);
    writeFileSync(join(state, 'failures.json'), JSON.stringify({ example: { count: 2, reason } }));
    const parked = (await status()).runs[0].goals[0];
    assert.equal(parked.state, 'parked');
    assert.equal(parked.reason, 'Repair stalled: candidate repeats an earlier rejection');
    assert.ok(!parked.reason.includes(homedir()));
    assert.ok(!parked.reason.includes('\n'));
    assert.ok(parked.reason.length <= 320);

    writeFileSync(join(state, 'failures.json'), JSON.stringify({ example: { count: 1, reason: 'Target checks rejected the candidate (exit 7)' } }));
    assert.equal((await status()).runs[0].goals[0].reason, 'Deterministic checks rejected the candidate');
    writeFileSync(join(state, 'failures.json'), JSON.stringify({ example: { count: 1, reason: 'Review rejected: "private reviewer output"' } }));
    assert.equal((await status()).runs[0].goals[0].reason, 'Independent review rejected the candidate');
    for (const reason of [
      'Candidate rejected: "private reviewer output"',
      'Native inference failed: private provider output',
      'arbitrary output with credentials',
      'Invalid independent verdict after reviewer retry',
    ]) {
      writeFileSync(join(state, 'failures.json'), JSON.stringify({ example: { count: 2, reason } }));
      const snapshot = await status();
      assert.ok(!JSON.stringify(snapshot).includes(reason));
      assert.ok(snapshot.runs[0].goals[0].reason);
    }
    for (const [reason, category] of [
      ['Review rejected: ' + JSON.stringify('private review '.repeat(80)), 'Independent review rejected the candidate'],
      ['Target checks rejected the candidate: ' + JSON.stringify({ stderr: 'private check '.repeat(100) }), 'Deterministic checks rejected the candidate'],
      ['Deterministic gate rejected the candidate: ' + JSON.stringify({ kind: 'check', stderr: 'private gate '.repeat(100) }), 'Deterministic checks rejected the candidate'],
    ]) {
      writeFileSync(join(state, 'failures.json'), JSON.stringify(recordFailure({}, 'example', reason, false)));
      const failed = (await status()).runs[0].goals[0];
      assert.equal(failed.reason, category);
      assert.ok(!JSON.stringify(failed).includes('private'));
    }

    await assert.rejects(collectStatus(repo, [{ store, state: manifest, manifest }]));
  } finally {
    rmSync(root, { recursive: true });
  }
});

test('browser renders failure reasons as text, not markup', async () => {
  class Element {
    className = '';
    textContent = '';
    children: Element[] = [];
    set innerHTML(_value: string) { assert.fail('Status must never become HTML'); }
    append(...children: Element[]) { this.children.push(...children); }
    replaceChildren(...children: Element[]) { this.children = children; }
  }
  const main = new Element();
  const reason = '<img src=x onerror=alert(1)>';
  const status = {
    host: 'fixture', time: 0, load: [0], landings: [],
    repo: { branch: 'fixture', commit: 'abc', time: 0, ahead: 0, changes: 0, subject: 'fixture' },
    runs: [{ name: 'fixture', landings: [], goals: [
      { id: 'failed', title: 'Fixture', state: 'failed', failures: 1, commit: null, reason },
    ] }],
  };
  const source = stripTypeScriptTypes(readFileSync(new URL('./app.ts', import.meta.url), 'utf8'))
    .replace('import.meta.url', '"https://example.invalid/app.js"');
  runInNewContext(source, {
    URL, setInterval() {},
    document: {
      hidden: false, addEventListener() {},
      querySelector: (selector: string) => selector === 'main' ? main : new Element(),
      createElement: () => new Element(),
    },
    fetch: async () => ({ ok: true, json: async () => status }),
  });
  await new Promise(resolve => setImmediate(resolve));
  const row = main.children[1].children[2].children[0];
  assert.equal(row.children.at(-1)?.className, 'reason');
  assert.equal(row.children.at(-1)?.textContent, reason);
});
