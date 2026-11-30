import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { finishLoop, loopSnapshot, readLandedTrailers, runLoop, singleGoalManifest, splitLoopManifest } from './native_loop.ts';
import { planPrompt, type ProposedGoal } from './native_planner.ts';
import type { PassRecord } from './native_planner_pass.ts';

const goal = (id: string, ...dependsOn: string[]) => ({ id, dependsOn });

export async function validateLoopFixture(): Promise<void> {
  const { goals, objective, queue } = splitLoopManifest({
    label: 'preserved',
    goals: [{ id: 'child', dependsOn: ['parent'], body: 'unchanged' }, { id: 'parent' }],
  });
  assert.equal(objective, undefined);
  assert.deepEqual(goals, [goal('child', 'parent'), goal('parent')]);
  assert.deepEqual(queue, {
    label: 'preserved',
    goals: [{ id: 'child', body: 'unchanged' }, { id: 'parent' }],
  });
  assert.deepEqual(JSON.parse(singleGoalManifest(queue, 'child')), {
    label: 'preserved', goals: [{ id: 'child', body: 'unchanged' }],
  });
  for (const dependsOn of [null, 'parent', [1], ['missing']]) {
    assert.throws(() => splitLoopManifest({ goals: [{ id: 'child', dependsOn }, { id: 'parent' }] }),
      /dependsOn|Unknown dependency/);
  }

  for (const objective of [null, undefined, 7, false, {}, '', ' \n\t']) {
    assert.throws(() => splitLoopManifest({ objective, goals: [] }), /objective.*nonblank/);
  }

  const snapshot = loopSnapshot([
    goal('waiting', 'parked'), goal('parked'), goal('already', 'parked'),
    goal('ready', 'already'), goal('also-ready'),
  ], new Set(['already', 'not-in-manifest']), new Set(['parked']));
  assert.deepEqual({ ...snapshot, tasks: snapshot.tasks.map(task => [task.id, task.state, task.dependsOn]) }, {
    tasks: [
      ['waiting', 'waiting', ['parked']], ['parked', 'parked', []], ['already', 'landed', ['parked']],
      ['ready', 'ready', ['already']], ['also-ready', 'ready', []],
    ],
    slots: 1, running: 0, tipHealthy: true, paused: false, plannerAllowed: false,
  });
  assert.deepEqual(finishLoop({ kind: 'plan' }, snapshot), { line: 'plan', status: 1 });
  assert.deepEqual(finishLoop({ kind: 'repair' }, snapshot), { line: 'repair', status: 1 });
  assert.deepEqual(finishLoop({ kind: 'wait', reason: 'paused', wakeOn: 'resume' }, snapshot),
    { line: 'wait paused resume', status: 1 });

  const cases = [
    {
      name: 'all dependencies must land first',
      goals: [goal('child', 'first', 'second'), goal('first'), goal('second')],
      initial: [], dispatches: ['first', 'second', 'child'], failures: [], status: 0,
    },
    {
      name: 'throwing and non-landing goals stay parked while unrelated work lands',
      goals: [goal('blocked', 'bad'), goal('also-blocked', 'miss'), goal('bad'), goal('miss'), goal('free')],
      initial: [], dispatches: ['bad', 'miss', 'free'], failures: ['bad', 'miss'], status: 1,
    },
    {
      name: 'main already contains the dependency',
      goals: [goal('child', 'parent'), goal('parent')],
      initial: ['parent'], dispatches: ['child'], failures: [], status: 0,
    },
    {
      name: 'main already contains every goal',
      goals: [goal('done')],
      initial: ['done'], dispatches: [], failures: [], status: 0,
    },
    {
      name: 'cyclic dependencies wait without dispatch',
      goals: [goal('a', 'b'), goal('b', 'a')],
      initial: [], dispatches: [], failures: [], status: 1,
    },
  ];
  for (const { name, goals, initial, dispatches, failures, status } of cases) {
    const landed = new Set(initial);
    const events: string[] = [];
    const failed: [string, string][] = [];
    const result = await runLoop(goals, {
      async readLanded() {
        events.push('read main');
        return new Set(landed);
      },
      async runGoal(id) {
        events.push(id);
        if (id === 'bad') throw new Error('rejected');
        if (id !== 'miss') landed.add(id);
      },
      reportFailure(id, error) {
        assert.ok(error instanceof Error);
        failed.push([id, error.message]);
      },
    });
    assert.deepEqual(events, [...dispatches.flatMap(id => ['read main', id]), 'read main'], name);
    assert.deepEqual(failed, failures.map(id => [id, id === 'bad' ? 'rejected' : 'goal did not land on main']), name);
    assert.deepEqual(result, { line: 'wait idle new-goal', status }, name);
  }

  async function* largeHistory() {
    yield Buffer.from('early\0');
    const chunk = Buffer.from('ignored\0'.repeat(8192));
    for (let i = 0; i < 129; i++) yield chunk;
    yield Buffer.from('la');
    yield Buffer.from('te\0');
  }
  const historyIds = new Set(['early', 'late']);
  assert.deepEqual(await runLoop([...historyIds].map(id => goal(id)), {
    async readLanded() {
      const landed = await readLandedTrailers(largeHistory(), historyIds);
      assert.deepEqual(landed, historyIds);
      return landed;
    },
    runGoal(id) {
      assert.fail(`Dispatched already landed goal ${id}`);
    },
    reportFailure(_id, error) {
      throw error;
    },
  }), { line: 'wait idle new-goal', status: 0 });
  await validatePlannerLoop();
}

async function validatePlannerLoop(): Promise<void> {
  const objective = ' Refresh the guide \u00e9 ';
  const manifest = { objective, goals: [{ id: 'done' }, { id: 'bad' }, { id: 'miss' }, { id: 'free' }] };
  const { goals, objective: parsedObjective, queue } = splitLoopManifest(manifest);
  assert.equal(parsedObjective, objective);
  assert.deepEqual(queue, { goals: manifest.goals });
  assert.equal(loopSnapshot(goals, new Set(), new Set(), parsedObjective).plannerAllowed, true);
  const existingIds = ['done', 'bad', 'miss', 'free'];
  const proposal = (id: string, dependsOn: string[]): ProposedGoal => ({
    id, title: 'Refresh docs', acceptance: 'Examples work', nonGoals: [], dependsOn, whyNow: 'Guide is out of date',
  });
  const first = proposal('first-proposal', ['done']);
  const second = proposal('second-proposal', [first.id, 'miss']);
  const prior = proposal('earlier-proposal', []);
  const pair = JSON.stringify({ goals: [first, second] });
  const empty = JSON.stringify({ goals: [], reason: ' Nothing timely ' });
  const reviewer = { provider: 'copilot', model: 'fixture-reviewer', effort: 'medium' } as const;
  const view = {
    ambitionHash: createHash('sha256').update(Buffer.from(objective, 'utf8')).digest('hex'),
    landingTip: 'a'.repeat(40),
  };
  const last = (emptyPasses: number): PassRecord => ({ ...view, finishedAt: 1000, emptyPasses });
  const wake = 601000;
  const cases: {
    name: string;
    last?: PassRecord;
    now?: number;
    raw?: string;
    prior?: ProposedGoal[];
    appended?: ProposedGoal[];
    afterTip?: string;
    afterObjective?: string;
    emptyPasses?: number;
    line?: string;
    error?: RegExp;
  }[] = [
    {
      name: 'two proposals append and reset the empty count', last: last(2), raw: pair,
      prior: [prior], appended: [first, second], emptyPasses: 0, line: 'planned 2 proposals',
    },
    {
      name: 'first pass creates proposal and pass files', raw: JSON.stringify({ goals: [first] }),
      appended: [first], emptyPasses: 0, line: 'planned 1 proposals',
    },
    {
      name: 'empty pass runs at the cooldown boundary', last: last(2), raw: empty,
      prior: [prior], emptyPasses: 3, line: 'planned none:  Nothing timely ',
    },
    { name: 'cooldown skips', last: last(2), now: wake - 1, line: 'plan skipped: cooldown' },
    { name: 'three empty passes skip after cooldown', last: last(3), line: 'plan skipped: empty-pass-limit' },
    {
      name: 'new main tip resets the empty count', last: { ...last(3), landingTip: 'old-tip' }, raw: empty,
      emptyPasses: 1, line: 'planned none:  Nothing timely ',
    },
    {
      name: 'new objective resets the empty count', last: { ...last(3), ambitionHash: 'old-hash' }, raw: empty,
      emptyPasses: 1, line: 'planned none:  Nothing timely ',
    },
    { name: 'invalid reply is recorded', raw: '{"goals":[]}', emptyPasses: 1, error: /Invalid planner reply/ },
    {
      name: 'main moving during inference discards proposals', last: last(2), raw: pair,
      afterTip: 'b'.repeat(40), emptyPasses: 2, error: /stale/,
    },
    {
      name: 'objective changing during inference discards proposals', raw: pair,
      afterObjective: 'A new objective', emptyPasses: 0, error: /stale/,
    },
  ];
  for (const test of cases) {
    const start = test.now ?? wake;
    let now = start;
    let calls = 0;
    let objectiveReads = 0;
    const landed = new Set(['done']);
    const dispatches: string[] = [];
    const failed: string[] = [];
    const reads: string[] = [];
    const writes: string[] = [];
    const state = new Map<string, unknown>();
    if (test.last) state.set('planner.json', test.last);
    if (test.prior) state.set('proposals.json', test.prior);
    const result = runLoop(goals, {
      readLanded(tip) {
        assert.equal(tip, view.landingTip, test.name);
        return new Set(landed);
      },
      runGoal(id) {
        dispatches.push(id);
        if (id === 'bad') throw new Error('rejected');
        if (id === 'free') landed.add(id);
      },
      reportFailure(id) {
        failed.push(id);
      },
    }, {
      objective: parsedObjective,
      reviewer,
      readTip: () => calls > 0 ? test.afterTip ?? view.landingTip : view.landingTip,
      readObjective() {
        objectiveReads++;
        return test.afterObjective ?? parsedObjective;
      },
      async infer(route, prompt) {
        calls++;
        assert.deepEqual(route, reviewer, test.name);
        assert.equal(prompt, planPrompt({
          objective, existingIds, recentLandings: ['done', 'free'], friction: ['bad', 'miss'],
        }), test.name);
        assert.notEqual(test.raw, undefined, test.name);
        now += 10;
        return test.raw ?? assert.fail('Unexpected inference');
      },
      now: () => now,
      readState(file) {
        reads.push(file);
        return state.get(file);
      },
      writeState(file, value) {
        writes.push(file);
        state.set(file, value);
      },
    });
    if (test.error) await assert.rejects(result, test.error, test.name);
    else assert.deepEqual(await result, { line: test.line, status: 1 }, test.name);

    const passed = test.emptyPasses !== undefined;
    assert.equal(calls, passed ? 1 : 0, test.name);
    assert.equal(objectiveReads, calls, test.name);
    assert.deepEqual(dispatches, ['bad', 'miss', 'free'], test.name);
    assert.deepEqual(failed, ['bad', 'miss'], test.name);
    assert.deepEqual(reads, test.appended ? ['planner.json', 'proposals.json'] : ['planner.json'], test.name);
    assert.deepEqual(writes, test.appended ? ['proposals.json', 'planner.json'] : passed ? ['planner.json'] : [], test.name);
    assert.deepEqual(state.get('planner.json'), passed
      ? { ...view, finishedAt: start + 10, emptyPasses: test.emptyPasses } : test.last, test.name);
    assert.deepEqual(state.get('proposals.json'), test.appended
      ? [...(test.prior ?? []), ...test.appended] : test.prior, test.name);
    assert.deepEqual(goals, existingIds.map(id => goal(id)), test.name);
    assert.deepEqual(queue, { goals: existingIds.map(id => ({ id })) }, test.name);
    assert.deepEqual(manifest, { objective, goals: existingIds.map(id => ({ id })) }, test.name);
  }
}
