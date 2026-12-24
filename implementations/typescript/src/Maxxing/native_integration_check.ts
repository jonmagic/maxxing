import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { collectStatus } from '../../../../dashboard/status.ts';
import { loadMarkdownGoals, writeMarkdownGoal } from './native_markdown_goals.ts';
import { readLandings } from './native_landings.ts';
import { appendEvent, pendingApprovals, readEvents, stateFiles, writeJsonAtomic } from './native_operator_state.ts';
import { loadScorecard, scorecardEvents } from './native_scorecard.ts';
import type { OperatorStatus } from './native_status.ts';
import type { Story } from './native_story.ts';
import { runTargetLoop, watchTarget } from './native_target_loop.ts';

export async function validateIntegrationFixture(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'maxxing-integration-'));
  const repo = join(root, 'checkout');
  const bare = join(root, 'target.git');
  const state = join(repo, '.maxxing', 'state');
  const goals = join(repo, '.maxxing', 'goals');
  const settings = join(root, 'settings.json');
  const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
  const stop = new AbortController();
  const env = {
    HOME: root, PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Maxxing Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Maxxing Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const command = { cwd: root, encoding: 'utf8' as const, env, timeout: 10_000, killSignal: 'SIGKILL' as const };
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], command).trim();
  const cli = (...args: string[]) => execFileSync(process.execPath, ['--no-addons', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', entry, ...args], command).trim();
  const tip = () => git(`--git-dir=${bare}`, 'rev-parse', 'main');
  const status = (): OperatorStatus => JSON.parse(cli('status', bare, state, goals, '--json'));
  const dashboard = async () => (await collectStatus(repo, [{ store: bare, state, manifest: goals }])).runs[0];
  let running: Promise<number> | undefined;
  let builds = 0;
  let reviews = 0;
  let plans = 0;
  const run = () => runTargetLoop(bare, state, goals, settings, stop.signal, async (_route, prompt) => {
    if (prompt.startsWith('Return only JSON {"edits"')) {
      builds++;
      assert.match(prompt, /Keep the fixture small/);
      assert.match(prompt, /Use one additional line/);
      assert.match(prompt, /Make the marker readable/);
      return '{"edits":[{"path":"marker.txt","old":"before","new":"before\\nafter"}]}';
    }
    if (prompt.startsWith('{')) {
      plans++;
      assert.match(prompt, /Make the marker readable/);
      assert.match(prompt, /Keep the fixture small/);
      return '{"goals":[],"reason":"The fixture is complete."}';
    }
    reviews++;
    assert.match(prompt, /Keep the fixture small/);
    return '{"accept":true,"reason":"The marker is clear and the check passed."}';
  });
  try {
    git('init', '-q', '--template=', '--initial-branch=main', repo);
    writeFileSync(join(repo, 'marker.txt'), 'before\n');
    git('-C', repo, 'add', '--', 'marker.txt');
    git('-C', repo, 'commit', '-qm', 'Fixture baseline');
    git('init', '-q', '--bare', '--template=', '--initial-branch=main', bare);
    git(`--git-dir=${bare}`, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', repo, 'main:main');
    const base = tip();
    assert.match(cli('init', repo), /\.maxxing\/config\.json/);
    writeFileSync(join(repo, '.maxxing', 'ambition.md'), '# Ambition\n\nMake the marker readable.\n');
    writeFileSync(join(repo, '.maxxing', 'hills.md'), '# Hills\n\n## Readability\n\nShip one clear marker.\n');
    writeFileSync(join(repo, '.maxxing', 'constraints.md'), '# Constraints\n\nKeep the fixture small.\n');
    writeFileSync(join(repo, '.maxxing', 'config.json'), '{"version":1,"protectedPaths":["marker.txt"]}');
    writeFileSync(settings, JSON.stringify({
      branch: 'main', editable: ['marker.txt'], protected: [], checks: [['grep', '-qx', 'after', 'marker.txt']],
      health: [['grep', '-qx', 'before', 'marker.txt']], landing: 'local',
    }));
    const goal = { id: 'extend-marker', title: 'Extend the marker', body: 'Add a second marker.', paths: ['marker.txt'],
      checks: ['grep -qx after marker.txt'], hill: 'Readability', metric: 'One new line' };
    writeMarkdownGoal(goals, goal);
    writeMarkdownGoal(goals, { ...goal, id: 'skip-marker', priority: 10, title: 'Skip this goal' });
    const hash = loadMarkdownGoals(goals).goals.find(item => item.id === goal.id)?.contractHash;
    assert.ok(hash);

    cli('pause', state, '--reason', 'Fixture pause');
    cli('dismiss', state, 'skip-marker', '--reason', 'Not needed');
    writeJsonAtomic(join(state, 'failures.json'), { [goal.id]: { count: 2, reason: 'Previously parked' } });
    cli('retry', state, goal.id, '--guidance', 'Use one additional line');
    assert.equal(await run(), 1);
    assert.equal(await run(), 1);
    assert.equal(builds, 0);
    const entries = readEvents(state, { goalId: goal.id, kind: 'goal.queued' });
    assert.deepEqual(entries.map(row => [row.contractHash, row.category]), [[hash, 'markdown']],
      'run-target observes the Markdown contract once, even before dispatch and across restarts');
    assert.equal(status().engine.paused, true);
    assert.equal((await dashboard()).engine.state, 'paused');
    assert.equal(readEvents(state, { kind: 'engine.paused' }).length, 1);
    assert.equal(existsSync(join(state, 'retry-requests', `${goal.id}.json`)), true);

    cli('resume', state);
    running = run();
    const approval = await Promise.race([
      running.then(status => { throw new Error(`Engine returned ${status} before requesting approval`); }),
      (async () => {
        for (let i = 0; i < 500 && !stop.signal.aborted; i++) {
          const approval = pendingApprovals(readEvents(state)).get(goal.id);
          if (approval) return approval;
          await sleep(50);
        }
      })(),
    ]);
    assert.ok(approval, `verified candidate requested approval; recent events: ${JSON.stringify(readEvents(state, { limit: 6 }))}`);
    assert.equal(tip(), base, 'approval precedes the ref update');
    assert.equal(status().active?.phase, 'awaiting-approval');
    assert.equal(status().goalStates[goal.id], 'awaiting-approval');
    const held = await dashboard();
    assert.equal(held.engine.active?.attemptId, approval.attemptId);
    assert.equal(held.approvals[0]?.commit, approval.commit);
    assert.equal(held.goals.find(item => item.id === 'skip-marker')?.state, 'dismissed');
    assert.deepEqual(JSON.parse(readFileSync(join(state, 'failures.json'), 'utf8')), {});
    const stale = spawnSync(process.execPath, ['--no-addons', entry, 'approve', state, goal.id, '--attempt', 'old', '--commit', approval.commit], command);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /Stale approval/);
    writeJsonAtomic(join(state, 'approvals', `${goal.id}.json`), {
      goalId: goal.id, decision: 'approve', expectedAttemptId: 'old', expectedCommit: approval.commit, decidedAt: new Date().toISOString(),
    });
    for (let i = 0; i < 30 && !readEvents(state, { kind: 'approval.stale' }).length; i++) await sleep(30);
    assert.equal(readEvents(state, { kind: 'approval.stale' }).length, 1);
    assert.equal(tip(), base);
    cli('approve', state, goal.id, '--attempt', approval.attemptId, '--commit', approval.commit);
    assert.equal(await running, 1, 'a dismissed goal is not reported as landed');
    running = undefined;

    const final = tip();
    assert.equal(final, approval.commit);
    assert.match(git(`--git-dir=${bare}`, 'log', '-1', '--format=%B'), new RegExp(`Contract-Hash: ${hash}`));
    assert.equal(cli('status', bare), `main ${final}`);
    const after = status();
    assert.equal(after.git.tip, final);
    assert.equal(after.goalStates[goal.id], 'landed');
    assert.equal(after.goalStates['skip-marker'], 'dismissed');
    assert.equal(after.active, undefined);
    assert.equal(existsSync(join(state, 'active-attempt.json')), false);
    const story: Story = JSON.parse(cli('story', bare, state, goals, '--format', 'json'));
    assert.equal(story.tip, final);
    assert.deepEqual(story.hills, [{ hill: 'Readability', landed: 1, total: 2 }]);
    assert.equal(story.timeline[0].commit, final);
    const sample = story.goalTiming?.samples.find(item => item.commit === final);
    assert.ok(sample && sample.entrySource === 'markdown-observation');
    assert.deepEqual(story.goalTiming?.unfinished, []);
    const view = await dashboard();
    assert.equal(view.goals.find(item => item.id === goal.id)?.state, 'landed');
    assert.equal(view.stats.firstTry, 1);
    assert.equal(view.approvals.length, 0);
    const event = JSON.parse(cli('events', state, '--goal', goal.id, '--kind', 'goal.landed', '--limit', '1'));
    assert.deepEqual([event.attemptId, event.commit, event.contractHash], [approval.attemptId, final, hash]);
    assert.equal(sample.queueToLandingMs, Date.parse(event.ts) - Date.parse(entries[0].ts));
    const reviewArgs = ['prepare-review', bare, state, goals, settings, base, final];
    const review = JSON.parse(cli(...reviewArgs));
    assert.deepEqual([review.kind, review.status, review.base, review.head], ['review-draft', 'needs-human', base, final]);
    assert.equal(review.title, goal.title);
    assert.equal(review.commits.length, 1);
    const [change] = review.commits;
    assert.deepEqual([change.goalId, change.commit, change.files], [goal.id, final, ['marker.txt']]);
    assert.match(review.body, /1 check.*independent review.*1 health/i);
    assert.doesNotMatch(JSON.stringify(review), /The marker is clear|after\\n|Fixture pause|maxxing-integration-/);
    const refused = (args: string[], reason: RegExp) => {
      const r = spawnSync(process.execPath, ['--no-addons', entry, ...args], command);
      assert.notEqual(r.status, 0);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, reason);
    };
    refused([...reviewArgs.slice(0, -1), 'a'.repeat(40)], /head does not match/i);
    refused([...reviewArgs.slice(0, -2), final, final], /empty review range/i);
    const changedSettings = join(root, 'changed-settings.json');
    const differentHealth = ['true'];
    writeJsonAtomic(changedSettings, { ...JSON.parse(readFileSync(settings, 'utf8')), health: [differentHealth] });
    refused([...reviewArgs.slice(0, -3), changedSettings, base, final], /verification evidence/i);
    const patch = join(state, 'evidence', approval.attemptId, 'candidate.diff');
    const recorded = readFileSync(patch);
    try {
      appendFileSync(patch, 'unreviewed change');
      refused(reviewArgs, /reviewed diff/i);
    } finally {
      writeFileSync(patch, recorded);
    }
    assert.equal(tip(), final);
    const scorecard = join(root, 'scorecard.json');
    const attempts = readEvents(state, { kind: 'attempt.started' });
    const plan = attempts.find(row => row.goalId === 'planner');
    const baseline = attempts.find(row => row.goalId === goal.id && row.attemptId !== approval.attemptId);
    assert.ok(plan?.attemptId && baseline?.attemptId);
    const emptyPlan = readEvents(state, { kind: 'plan.finished' });
    assert.equal(emptyPlan.length, 1);
    assert.deepEqual([emptyPlan[0].attemptId, emptyPlan[0].category], [plan.attemptId, 'empty']);
    appendEvent(state, { kind: 'attempt.started', attemptId: 'failed', goalId: 'other', summary: 'Another attempt' });
    const failure = appendEvent(state, { kind: 'attempt.failed', attemptId: 'failed', goalId: 'other', summary: 'Check failed' });
    const cohort = {
      version: 1, from: attempts[0].ts, until: new Date(Date.parse(failure.ts) + 1).toISOString(),
      outcomes: { marker: [final] },
    };
    const score = (...args: string[]) => cli('story', bare, state, goals, '--scorecard', scorecard, ...args);
    writeJsonAtomic(scorecard, cohort);
    assert.match(score(), /1 verified outcome.*per billed USD: unknown/);
    const costs = { [approval.attemptId]: 1, [plan.attemptId]: 0.5, [baseline.attemptId]: 0 };
    const billing = { complete: true, usdByAttempt: { ...costs, failed: 0.5 } };
    writeJsonAtomic(scorecard, { ...cohort, billing });
    const measured = JSON.parse(score('--format', 'json')).scorecard;
    assert.equal(measured.verifiedOutcomes, 1);
    assert.equal(measured.failedAttempts, 1);
    assert.equal(measured.billedUsd, 2);
    assert.equal(measured.verifiedPerUsd, 0.5);
    const history = readLandings(bare);
    const journal = scorecardEvents(state);
    const legacy = journal.map(e => e.kind === 'plan.finished'
      ? { ...e, attemptId: undefined, goalId: undefined, contractHash: undefined } : e);
    assert.equal(loadScorecard(scorecard, state, history, legacy).billedUsd, 2);
    const unpaired = [...legacy, { ...failure, kind: 'plan.finished', outcome: 'finished', attemptId: undefined, goalId: undefined }];
    assert.equal(loadScorecard(scorecard, state, history, unpaired).billedUsd, null);
    const withoutReview = journal.filter(e => e.kind !== 'review.finished');
    assert.equal(loadScorecard(scorecard, state, history, withoutReview).verifiedOutcomes, 0);
    const reverted = { ...history, landings: [], rolledBack: [final] };
    assert.equal(loadScorecard(scorecard, state, reverted, journal).verifiedPerUsd, null);
    const split = [...journal, { ...failure, kind: 'triage.retry', attemptId: undefined, ts: cohort.until }];
    assert.equal(loadScorecard(scorecard, state, history, split).billedUsd, null, 'triage outside the billing interval');
    for (const partial of [
      { ...billing, complete: false },
      { complete: true, usdByAttempt: Object.fromEntries(Object.keys(billing.usdByAttempt).map(id => [id, 0])) },
    ]) {
      writeJsonAtomic(scorecard, { ...cohort, billing: partial });
      assert.equal(JSON.parse(score('--format', 'json')).scorecard.verifiedPerUsd, null);
    }
    writeJsonAtomic(scorecard, { ...cohort, billing: { complete: true, usdByAttempt: costs } });
    assert.equal(JSON.parse(score('--format', 'json')).scorecard.verifiedPerUsd, null, 'missing failed attempt spend');
    writeJsonAtomic(scorecard, { ...cohort, billing, outcomes: { grouped: [final, base] } });
    const incomplete = JSON.parse(score('--format', 'json')).scorecard;
    assert.equal(incomplete.verifiedOutcomes, 0);
    assert.equal(incomplete.unverifiedOutcomes, 1);
    assert.equal(incomplete.verifiedPerUsd, null);
    writeJsonAtomic(scorecard, { ...cohort, billing, outcomes: { marker: [final], duplicate: [final] } });
    const invalid = spawnSync(process.execPath, ['--no-addons', entry, 'story', bare, state, '--scorecard', scorecard], command);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /duplicate commit/);
    writeJsonAtomic(scorecard, { ...cohort, billing: { ...billing, usdByAttempt: { ...costs, failed: -1 } } });
    const negative = spawnSync(process.execPath, ['--no-addons', entry, 'story', bare, state, '--scorecard', scorecard], command);
    assert.notEqual(negative.status, 0);
    assert.match(negative.stderr, /invalid billed USD/);
    assert.equal(readEvents(state, { goalId: goal.id, kind: 'approval.decided' })[0]?.outcome, 'approve');
    assert.deepEqual([builds, reviews, plans], [1, 1, 1]);
    cli('drain', state, '--reason', 'Fixture done');
    assert.equal(await run(), 0);
    assert.equal(readEvents(state, { kind: 'engine.draining' }).length, 1);
    assert.equal((await dashboard()).engine.state, 'draining');
    const foreign = git(`--git-dir=${bare}`, 'commit-tree', `${final}^{tree}`, '-p', final, '-m', 'Not a Maxxing landing');
    git(`--git-dir=${bare}`, 'update-ref', 'refs/heads/main', foreign, final);
    refused([...reviewArgs.slice(0, -1), foreign], /linear range of native landings/);

    // Rehearse a separate target with an outcome but no prewritten goals.
    const target = join(root, 'units.git');
    const privateState = join(root, 'units-state');
    const manifest = join(root, 'units.json');
    const rules = join(root, 'units-settings.json');
    const local = (...args: string[]) => git(`--git-dir=${target}`, ...args);
    writeFileSync(join(repo, 'units.js'), 'module.exports = n => n;\n');
    writeFileSync(join(repo, 'usage.txt'), 'Temperature\n');
    git('-C', repo, 'add', '--', 'units.js', 'usage.txt');
    git('-C', repo, 'commit', '-qm', 'Temperature fixture');
    git('init', '-q', '--bare', '--template=', '--initial-branch=main', target);
    local('fetch', '-q', '--no-tags', '--no-write-fetch-head', repo, 'main:main');
    const initial = local('rev-parse', 'main');
    writeJsonAtomic(join(root, 'maxxing.json'), { hills: 'units-hills.md' });
    writeFileSync(join(root, 'units-hills.md'), '# Hills\n\n## unit-conversion\n\nConvert temperatures.\n\n## Other notes\n');
    writeJsonAtomic(manifest, {
      objective: 'Convert Celsius to Fahrenheit and document the output unit.', goals: [], openAiCallsPerDay: 0,
      openAiBuilder: { provider: 'openai', model: 'unused', effort: 'low' },
      copilotBuilder: { provider: 'copilot', model: 'builder', effort: 'low' },
      copilotReviewer: { provider: 'copilot', model: 'judge', effort: 'low' },
    });
    const conversionCheck = ['node', '-e', "const f=require('./units.js');if(f(0)!==32||f(100)!==212)process.exit(1)"];
    const syntaxCheck = ['node', '--check', 'units.js'];
    writeJsonAtomic(rules, {
      branch: 'main', landing: 'local', editable: ['units.js', 'usage.txt'], protected: [],
      checks: [conversionCheck], health: [syntaxCheck],
    });
    const steps = [
      { id: 'conversion', title: 'Convert Celsius to Fahrenheit', path: 'units.js', old: 'n => n', value: 'n => n * 9 / 5 + 32' },
      { id: 'unit-label', title: 'Label Fahrenheit output', path: 'usage.txt', old: 'Temperature', value: 'Temperature (Fahrenheit)' },
    ];
    let built = 0, reviewed = 0;
    const result = await runTargetLoop(target, privateState, manifest, rules, undefined, async (route, prompt) => {
      if (prompt.startsWith('{')) {
        assert.match(prompt, /units\.js/);
        assert.match(prompt, /usage\.txt/);
        assert.deepEqual(JSON.parse(prompt).hillIds, ['unit-conversion']);
        return JSON.stringify({ goals: steps.map(({ id, title, path }, i) => ({
          id, title, acceptance: title, nonGoals: ['No other features'], whyNow: 'Meet the requested outcome',
          ...(i === 0 && { hill: 'unit-conversion' }),
          dependsOn: i ? ['conversion'] : [], editableFiles: [path], contextFiles: [], checks: [],
        })) });
      }
      if (route.model === 'builder') {
        const { id, path, old, value } = steps[built++];
        assert.ok(prompt.includes(id));
        return JSON.stringify({ edits: [{ path, old, new: value }] });
      }
      assert.equal(route.model, 'judge');
      assert.ok(JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)).diff.includes(steps[reviewed++].value));
      return '{"accept":true,"reason":"Matches the expected change."}';
    });
    assert.deepEqual([result, built, reviewed], [0, 2, 2]);
    const head = local('rev-parse', 'main');
    const refs = local('show-ref');
    const unitsEvents = scorecardEvents(privateState);
    const unitPlans = unitsEvents.filter(e => e.kind === 'attempt.started' && e.goalId === 'planner');
    assert.equal(unitPlans.length, 1);
    const finishes = unitsEvents.filter(e => e.kind === 'plan.finished');
    assert.equal(finishes.length, 1, 'cooldown must not manufacture a second planner completion');
    assert.equal(finishes[0].attemptId, unitPlans[0].attemptId);
    assert.equal(finishes[0].category, 'proposed');
    const skip = unitsEvents.find(e => e.kind === 'plan.skipped');
    assert.ok(skip && skip.category === 'cooldown' && !skip.attemptId);
    const journalBefore = readFileSync(join(privateState, stateFiles.events));
    const packet = JSON.parse(cli('prepare-review', target, privateState, manifest, rules, initial, head));
    assert.deepEqual(packet.commits.map((c: { goalId: string }) => c.goalId), ['conversion', 'unit-label']);
    assert.deepEqual(packet.commits.map((c: { ambitionId: string }) => c.ambitionId), ['unit-conversion', 'unassigned']);
    const unitsStory: Story = JSON.parse(cli('story', target, privateState, manifest, '--format', 'json'));
    assert.deepEqual(unitsStory.goalTiming?.samples.map(s => s.entrySource), ['planner-admission', 'planner-admission']);
    assert.equal(unitsStory.goalTiming?.intervals.queueToLanding.count, 2);
    assert.deepEqual(unitsStory.hills, [
      { hill: 'unassigned', landed: 1, total: 1 },
      { hill: 'unit-conversion', landed: 1, total: 1 },
    ]);
    const starts = unitsEvents.filter(e => e.kind === 'attempt.started');
    writeJsonAtomic(scorecard, {
      version: 1, from: starts[0].ts, until: new Date().toISOString(),
      outcomes: { conversion: packet.commits.map((c: { commit: string }) => c.commit) },
      billing: { complete: true, usdByAttempt: Object.fromEntries(starts.map(e => [e.attemptId, 1])) },
    });
    const unitsScore = loadScorecard(scorecard, privateState, readLandings(target), unitsEvents);
    assert.equal(unitsScore.verifiedPerUsd, 1 / starts.length, 'a skip must not invalidate an otherwise complete window');
    const restricted = join(root, 'restricted.json');
    writeJsonAtomic(restricted, { ...JSON.parse(readFileSync(rules, 'utf8')), protected: ['units.js'] });
    refused(['prepare-review', target, privateState, manifest, restricted, initial, head], /protected or out-of-scope/);
    assert.equal(local('show', 'main:usage.txt'), 'Temperature (Fahrenheit)');
    assert.equal(local('show-ref'), refs);
    assert.equal(local('remote'), '');
    assert.equal(git('-C', repo, 'rev-parse', 'HEAD'), initial);
    assert.deepEqual(readFileSync(join(privateState, stateFiles.events)), journalBefore);
    // A single watch owns successive batches. No external goal, wake or clock advance.
    const watched = join(root, 'watch.git');
    const watchedState = join(root, 'watch-state');
    const watchedRules = join(root, 'watch-settings.json');
    git('init', '-q', '--bare', '--template=', '--initial-branch=main', watched);
    git(`--git-dir=${watched}`, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', repo, 'main:main');
    const drain = () => writeJsonAtomic(join(watchedState, 'drain.json'), { requestedAt: new Date().toISOString() });
    writeFileSync(watchedRules, '{');
    const correct = setTimeout(() => writeFileSync(watchedRules, readFileSync(rules)), 100);
    // Bound inactivity between calls, allowing for slow sandboxed Git reads.
    // A ten-minute cooldown between productive passes must still fail.
    const watchdog = setTimeout(drain, 180_000);
    let batch = 0;
    try {
      const status = await watchTarget(watched, watchedState, manifest, watchedRules, async (route, prompt) => {
        watchdog.refresh();
        if (prompt.startsWith('{')) {
          const lock = spawnSync('/usr/bin/lockf', ['-k', '-s', '-t', '0', join(watchedState, 'queue.lock'), '/usr/bin/true'], command);
          assert.equal(lock.status, 75, 'a competing launch cannot acquire the active queue lease');
          const plan = JSON.parse(prompt);
          assert.deepEqual(plan.recentLandings, steps.slice(0, batch).reverse().map(s => s.id));
          if (batch === steps.length) {
            drain();
            return '{"goals":[],"reason":"Both changes landed."}';
          }
          const { id, title, path } = steps[batch++];
          return JSON.stringify({ goals: [{ id, title, acceptance: title, whyNow: 'Finish conversion',
            nonGoals: [], dependsOn: batch === 2 ? ['conversion'] : [], editableFiles: [path], contextFiles: [], checks: [] }] });
        }
        const { path, old, value } = steps[batch - 1];
        if (route.model === 'builder') return JSON.stringify({ edits: [{ path, old, new: value }] });
        assert.equal(route.model, 'judge');
        return '{"accept":true,"reason":"Verified."}';
      });
      assert.equal(status, 0);
      assert.equal(batch, 2);
      assert.equal(readEvents(watchedState, { kind: 'engine.started' }).length, 3);
      assert.deepEqual(readEvents(watchedState, { kind: 'plan.finished' }).map(e => e.category), ['proposed', 'proposed', 'empty']);
      assert.equal(git(`--git-dir=${watched}`, 'rev-parse', 'main^{tree}'), local('rev-parse', 'main^{tree}'));
      assert.match(cli('run-target', watched, watchedState, manifest, watchedRules, '--watch'), /wait draining/,
        'a new CLI watch can acquire the released lease and respects a persistent drain');
    } finally {
      clearTimeout(correct);
      clearTimeout(watchdog);
    }

    const replayManifest = join(root, 'units-replay.json');
    writeFileSync(join(root, 'units-hills.md'), '# Hills\n\n## another-direction\n');
    writeJsonAtomic(replayManifest, { ...JSON.parse(readFileSync(manifest, 'utf8')),
      goals: JSON.parse(readFileSync(join(privateState, 'admitted.json'), 'utf8')) });
    const prompts: Array<readonly string[]> = [];
    const replay = await runTargetLoop(target, join(root, 'units-replay-state'), replayManifest, rules, undefined, async (_, prompt) => {
      prompts.push(JSON.parse(prompt).recentLandings);
      return '{"goals":[],"reason":"Both changes are already retained."}';
    });
    assert.equal(replay, 0);
    assert.equal(prompts.length, 1);
    assert.deepEqual(prompts[0], ['unit-label', 'conversion'], 'the planner sees the newest landing first, not its prerequisite');
    assert.equal(local('show-ref'), refs);
  } finally {
    stop.abort();
    await running?.catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
}
