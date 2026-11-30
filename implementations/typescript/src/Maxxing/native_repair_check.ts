import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from './native_command.ts';
import { runLoop } from './native_loop.ts';
import { RepairStalledError } from './native_repair.ts';
import { runTargetQueue } from './native_target_queue.ts';

export async function validateRepairFixture(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'maxxing-repair-'));
  const bare = join(root, 'target.git');
  const state = join(root, 'state');
  const manifest = join(root, 'queue.json');
  const settings = join(root, 'settings.json');
  const queue = (title: string) => JSON.stringify({
    goals: [{ id: 'repair', ambitionId: 'fixture', title, body: 'Replace original.',
      editableFiles: ['fixture.txt'], contextFiles: [], checks: [{ args: ['true'], expectedOutput: '' }] }],
    openAiCallsPerDay: 0, retryFailedCandidate: true,
    openAiBuilder: { provider: 'openai', model: 'offline', effort: 'low' },
    copilotBuilder: { provider: 'copilot', model: 'offline-builder', effort: 'low' },
    copilotReviewer: { provider: 'copilot', model: 'offline-reviewer', effort: 'low' },
  });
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
    return result.stdout.toString();
  }
  try {
    await git('init', '-q', '--template=', '--initial-branch=main', 'seed');
    writeFileSync(join(root, 'seed', 'fixture.txt'), 'original\n');
    await git('-C', 'seed', 'add', '--all');
    await git('-C', 'seed', 'commit', '-qm', 'Fixture baseline');
    await git('init', '--bare', '-q', '--template=', '--initial-branch=main', bare);
    await git(`--git-dir=${bare}`, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', join(root, 'seed'), 'main:main');
    const tip = () => git(`--git-dir=${bare}`, 'rev-parse', 'main');
    const base = await tip();
    writeFileSync(settings, JSON.stringify({
      branch: 'main', editable: ['fixture.txt'], protected: [], checks: [['true']], health: [['true']], landing: 'local',
    }));
    for (const scenario of ['oversized-review', 'whitespace-review', 'malformed-once', 'malformed-twice', 'oversized-approval'] as const) {
      const target = join(root, `${scenario}.git`);
      const storage = join(root, `${scenario}-state`);
      await git('init', '--bare', '-q', '--template=', '--initial-branch=main', target);
      await git(`--git-dir=${target}`, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', join(root, 'seed'), 'main:main');
      writeFileSync(manifest, queue(scenario));
      let builds = 0;
      let reviews = 0;
      let feedback: string | undefined;
      const repairing = scenario.endsWith('-review');
      const reason = (scenario === 'whitespace-review' ? ' '.repeat(2000) : '') +
        'Production defect: ' + '\u{1f642}'.repeat(380);
      const execute = () => runTargetQueue(target, storage, manifest, settings, {
        async infer(route, prompt) {
          if (route.model === 'offline-builder') {
            ++builds;
            const request = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
            if (builds === 2) {
              assert.equal(request.diagnostic.review, feedback);
              assert.ok(Buffer.byteLength(request.diagnostic.review) < 1024);
            }
            return JSON.stringify({ edits: [{ path: 'fixture.txt', old: 'original', new: builds === 1 ? 'A' : 'B' }] });
          }
          ++reviews;
          if (scenario === 'oversized-approval') return JSON.stringify({ accept: true, reason });
          if (scenario.startsWith('malformed')) {
            assert.equal(prompt.includes('previous reply was malformed'), reviews === 2);
            if (scenario === 'malformed-twice' || reviews === 1) return '{"accept":true}';
          } else if (reviews === 1) {
            feedback = 'Production defect: ' + '\u{1f642}'.repeat(248) + '[truncated]';
            return JSON.stringify({ accept: false, reason });
          }
          return '{"accept":true,"reason":"Verified repaired candidate"}';
        },
        report() {},
      });
      if (scenario === 'malformed-twice' || scenario === 'oversized-approval') {
        await assert.rejects(execute, /Invalid independent verdict after reviewer retry/);
        assert.equal(await git(`--git-dir=${target}`, 'rev-parse', 'main'), base);
      } else {
        await execute();
        assert.equal((await git(`--git-dir=${target}`, 'show', 'main:fixture.txt')).trim(),
          repairing ? 'B' : 'A');
      }
      assert.equal(builds, repairing ? 2 : 1);
      assert.equal(reviews, 2);
      const attempts = readdirSync(join(storage, 'evidence'));
      assert.equal(attempts.length, builds);
      if (scenario.startsWith('malformed')) {
        const evidence = join(storage, 'evidence', attempts[0]);
        assert.equal(readFileSync(join(evidence, 'review.json'), 'utf8'), '{"accept":true}');
        assert.ok(readFileSync(join(evidence, 'review-retry.json'), 'utf8'));
      }
    }
    writeFileSync(manifest, queue('Alternation'));
    let builds = 0;
    let reviews = 0;
    let repeatedFailure = false;
    const run = () => runTargetQueue(bare, state, manifest, settings, {
      async infer(route) {
        if (route.model === 'offline-builder') {
          ++builds;
          return JSON.stringify({ edits: [{ path: 'fixture.txt', old: 'original', new: builds % 2 ? 'A' : 'B' }] });
        }
        assert.equal(route.model, 'offline-reviewer');
        ++reviews;
        const reason = repeatedFailure ? 'Same deterministic objection' : `Different objection ${reviews}`;
        return JSON.stringify({ accept: false, reason });
      },
    });
    await assert.rejects(run(), /Review rejected/);
    let stalled: RepairStalledError | undefined;
    await assert.rejects(run(), error => {
      assert.ok(error instanceof RepairStalledError);
      stalled = error;
      return /candidate repeats/.test(error.message);
    });
    assert.equal(builds, 3);
    assert.equal(reviews, 2);
    assert.equal(await tip(), base);

    writeFileSync(manifest, queue('Same failure on different candidates'));
    repeatedFailure = true;
    await assert.rejects(run(), /different candidate has the same failure/);
    assert.equal(builds, 5);
    assert.equal(reviews, 4);
    assert.equal(await tip(), base);
    const evidence = join(state, 'evidence');
    const receipts = readdirSync(evidence).flatMap(id => readdirSync(join(evidence, id)).includes('stall.json')
      ? [JSON.parse(readFileSync(join(evidence, id, 'stall.json'), 'utf8'))] : []);
    assert.deepEqual(receipts.map(receipt => receipt.reason).sort(), ['candidate', 'failure']);
    for (const { previous } of receipts) {
      assert.match(readFileSync(join(evidence, previous.attempt, 'candidate.diff'), 'utf8'), /-original\n\+[AB]/);
      assert.match(readFileSync(join(evidence, previous.attempt, 'review.json'), 'utf8'), /"accept":false/);
    }

    let failures: string | null = null;
    let dispatches = 0;
    const pass = () => runLoop([{ id: 'repair', dependsOn: [] }], {
      async readLanded() { return new Set(); },
      async runGoal() { dispatches++; throw stalled; },
      reportFailure() {},
    }, undefined, {
      readFailures: () => failures,
      readState: () => undefined,
      writeState(file, value) {
        assert.equal(file, 'failures.json');
        failures = JSON.stringify(value);
      },
    });
    assert.ok(stalled);
    assert.equal((await pass()).status, 1);
    assert.equal((await pass()).status, 1);
    assert.equal(dispatches, 1);
  } finally {
    rmSync(root, { recursive: true });
  }
}
