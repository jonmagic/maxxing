import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from './native_command.ts';
import { goalHash, parseQueue } from './native_contracts.ts';
import { pinGit, pinTargetGit } from './native_git.ts';
import { runRepositoryLoop } from './native_loop.ts';
import { parseTargetSettings } from './native_target.ts';
import { runTargetLoop } from './native_target_loop.ts';
import { parseTargetQueue } from './native_target_manifest.ts';
import { runTargetQueue, targetTrailers } from './native_target_queue.ts';

export async function validateRollbackFixture(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'maxxing-rollback-fixture-'));
  const bare = join(root, 'target.git');
  const state = join(root, 'state');
  const settings = join(root, 'settings.json');
  const manifest = join(root, 'manifest.json');
  const goal = {
    id: 'fault', ambitionId: 'fixture', title: 'Update fixture', body: 'Keep the health marker intact.',
    editableFiles: ['status.txt'], contextFiles: [], checks: [{ args: ['true'], expectedOutput: '' }],
  };
  const queue = JSON.stringify({
    goals: [goal], openAiCallsPerDay: 0,
    openAiBuilder: { provider: 'openai', model: 'offline', effort: 'low' },
    copilotBuilder: { provider: 'copilot', model: 'offline-builder', effort: 'low' },
    copilotReviewer: { provider: 'copilot', model: 'offline-reviewer', effort: 'low' },
  });
  const settingsFor = (expected: string) => JSON.stringify({
    branch: 'main', editable: ['status.txt'], protected: [], checks: [['true']],
    health: [['grep', '-qx', expected, 'status.txt']], landing: 'local',
  });
  const [parsedGoal] = parseTargetQueue(Buffer.from(queue), parseTargetSettings(Buffer.from(settingsFor('green')))).goals;
  const trailers = targetTrailers(parsedGoal);
  const pin = () => pinTargetGit(bare, path => path === 'status.txt');
  const run = () => runTargetLoop(bare, state, manifest, settings);
  async function git(...args: string[]) {
    const result = await runCommand(['/usr/bin/git', '-c', 'maintenance.auto=false', ...args], {
      cwd: root, timeoutMs: 10_000, maxOutputBytes: 32_768,
      env: {
        PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
    });
    assert.equal(result.termination, 'exit');
    assert.equal(result.code, 0, result.stderr.toString());
    return result.stdout.toString().trimEnd();
  }
  const bareGit = (...args: string[]) => git(`--git-dir=${bare}`, ...args);
  try {
    writeFileSync(manifest, queue);
    writeFileSync(settings, settingsFor('absent'));
    await git('init', '-q', '--template=', '--initial-branch=main', 'seed');
    writeFileSync(join(root, 'seed', 'status.txt'), 'green\n');
    await git('-C', 'seed', 'add', '--all');
    await git('-C', 'seed', 'commit', '-qm', 'Fixture baseline');
    await git('init', '--bare', '-q', '--template=', '--initial-branch=main', bare);
    await bareGit('fetch', '-q', '--no-tags', '--no-write-fetch-head', join(root, 'seed'), 'main:main');
    const base = await pin();
    const brokenTree = await base.stage([{ path: 'status.txt', content: Buffer.from('red\n') }], join(root, 'index'));
    const landing = await base.candidateCommit(brokenTree,
      `Apply fixture goal\n\nGoal-Id: ${goal.id}\nContract-Hash: ${trailers['Contract-Hash']}\nAttempt-Id: fixture\nAmbition-Id: fixture\n`);
    await base.compareAndSwap(base.commit, landing);

    await assert.rejects(run(), /Rollback health rejected the parent/);
    assert.equal(await bareGit('rev-parse', 'main'), landing);
    writeFileSync(settings, settingsFor('green'));
    assert.equal(await run(), 1);
    const rollback = await bareGit('rev-parse', 'main');
    assert.notEqual(rollback, landing);
    assert.equal(await bareGit('rev-parse', 'main^'), landing);
    assert.equal(await bareGit('rev-parse', 'main^{tree}'), await bareGit('rev-parse', `${base.commit}^{tree}`));
    assert.match(await bareGit('log', '-1', '--format=%B'), new RegExp(`\\nRollback-Of: ${landing}$`));

    rmSync(state, { recursive: true });
    assert.equal(await (await pin()).completed(trailers), false);
    let builds = 0;
    await runTargetQueue(bare, state, manifest, settings, {
      async infer(route) {
        if (route.model === 'offline-reviewer') return '{"accept":true,"reason":"The health marker stays green."}';
        assert.equal(route.model, 'offline-builder');
        builds++;
        return '{"edits":[{"path":"status.txt","old":"green","new":"green\\nretry"}]}';
      },
    });
    assert.equal(builds, 1);
    const retried = await bareGit('rev-parse', 'main');
    assert.equal(await bareGit('rev-parse', 'main^'), rollback);

    await git('init', '-q', '--template=', '--initial-branch=fixture', 'human');
    await git('-C', 'human', 'fetch', '-q', '--no-tags', '--no-write-fetch-head', bare, 'main:main');
    await git('-C', 'human', 'switch', '-q', 'main');
    await git('-C', 'human', 'revert', '--no-edit', retried);
    await git('-C', 'human', 'push', '-q', bare, 'main:main');
    const human = await bareGit('rev-parse', 'main');
    assert.doesNotMatch(await bareGit('log', '-1', '--format=%B'), /Rollback-Of:/);
    rmSync(state, { recursive: true });
    assert.equal(await (await pin()).completed(trailers), true);
    assert.equal(await (await pin()).completed(targetTrailers({ ...parsedGoal, title: 'Changed contract' })), false);
    assert.equal(await run(), 0);
    assert.equal(await bareGit('rev-parse', 'main'), human);

    const self = join(root, 'self.git');
    const selfState = join(root, 'self-state');
    const selfManifest = join(root, 'self.json');
    const prefix = 'implementations/typescript/src/Maxxing';
    const selfSeed = join(root, 'self');
    const selfSource = join(selfSeed, prefix);
    mkdirSync(selfSource, { recursive: true });
    copyFileSync(new URL('./main.ts', import.meta.url), join(selfSource, 'main.ts'));
    writeFileSync(join(selfSource, 'health.ts'), 'export const healthy = true;\n');
    const selfQueue = { ...JSON.parse(queue), goals: [{
      id: 'self-fault', ambitionId: 'fixture', title: 'Self rollback fixture', body: 'Verify the culprit and repair checks.',
      language: 'typescript', editableFiles: [`${prefix}/health.ts`], contextFiles: [],
      checks: [{ args: ['--version'], expectedOutput: 'fixture goal output' }],
    }] };
    const [selfGoal] = parseQueue(Buffer.from(JSON.stringify(selfQueue))).goals;
    const selfCheck = (expectedOutput: string) => writeFileSync(selfManifest, JSON.stringify({
      ...selfQueue, regressionChecks: [{ args: ['--version'], expectedOutput }],
    }));
    await git('-C', selfSeed, 'init', '-q', '--template=', '--initial-branch=main');
    await git('-C', selfSeed, 'add', '--all');
    await git('-C', selfSeed, 'commit', '-qm', 'Self fixture baseline');
    await git('init', '--bare', '-q', '--template=', '--initial-branch=main', self);
    await git(`--git-dir=${self}`, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', selfSeed, 'main:main');
    const selfBase = await pinGit(self);
    const unhealthyTree = await selfBase.stage([{ path: `${prefix}/health.ts`, content: Buffer.from('export const healthy = ;\n') }], join(root, 'self-index'));
    const selfLanding = await selfBase.candidateCommit(unhealthyTree,
      `Apply self fixture\n\nGoal-Id: ${selfGoal.id}\nContract-Hash: ${goalHash(selfGoal)}\nAttempt-Id: fixture\nAmbition-Id: fixture\n`);
    await selfBase.compareAndSwap(selfBase.commit, selfLanding);
    const runSelf = () => runRepositoryLoop(self, selfState, selfManifest, () => { throw new Error('Unexpected builder'); });
    selfCheck('unmet regression');
    await assert.rejects(runSelf, /Rollback health rejected the parent/);
    assert.equal((await pinGit(self)).commit, selfLanding);
    selfCheck('maxxing-typescript 0.1.0');
    assert.equal(await runSelf(), 1);
    const restored = await pinGit(self);
    assert.equal(restored.tree, selfBase.tree);
    assert.equal(await restored.completed({ 'Goal-Id': selfGoal.id, 'Contract-Hash': goalHash(selfGoal), 'Ambition-Id': 'fixture' }), false);
    assert.match(readFileSync(join(selfState, 'events.jsonl'), 'utf8'), /"kind":"rollback.applied"/);
  } finally {
    rmSync(root, { recursive: true });
  }
}
