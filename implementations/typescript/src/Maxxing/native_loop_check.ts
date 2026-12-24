import assert from 'node:assert/strict';
import { finishLoop, loopSnapshot, readLandedTrailers, runLoop, singleGoalManifest, splitLoopManifest } from './native_loop.ts';
import { validateLoopFailuresFixture } from './native_loop_failures_check.ts';
import { validateLoopPlannerFixture } from './native_loop_planner_check.ts';
import { nextAction } from './native_scheduler.ts';

const goal = (id: string, ...dependsOn: string[]) => ({ id, dependsOn });

// Exhaust small dependency graphs against the original goals and receipts,
// independent of the scheduler's derived readiness states.
function checkProgress(): void {
  const ids = ['a', 'b', 'c'];
  const dependencies = [[], ['a'], ['b'], ['a', 'c'], ['missing']];
  const flags = [false, true];
  let count = 0;
  for (const a of dependencies) for (const b of dependencies) for (const c of dependencies) {
    const goals = [goal('a', ...a), goal('b', ...b), goal('c', ...c)];
    // Each goal can be unfinished, landed or parked.
    for (let assignment = 0; assignment < 27; assignment++) {
      const states = ids.map((_, i) => Math.floor(assignment / 3 ** i) % 3);
      const landed = new Set(ids.filter((_, i) => states[i] === 1));
      const parked = new Set(ids.filter((_, i) => states[i] === 2));
      const eligible = goals.find((g, i) => states[i] === 0 && g.dependsOn.every(id => landed.has(id)));
      for (const planning of flags) {
        const snapshot = loopSnapshot(goals, landed, parked, planning ? 'keep improving' : undefined);
        for (const paused of flags) for (const tipHealthy of flags) for (const slots of [0, 1]) {
          const action = nextAction({ ...snapshot, paused, tipHealthy, slots });
          if (paused) assert.deepEqual(action, { kind: 'wait', reason: 'paused', wakeOn: 'resume' });
          else if (!tipHealthy) assert.equal(action.kind, 'repair');
          else if (!slots) assert.deepEqual(action, { kind: 'wait', reason: 'no-slot', wakeOn: 'slot-released' });
          else if (eligible) assert.deepEqual(action, { kind: 'dispatch', taskId: eligible.id });
          else if (planning) assert.equal(action.kind, 'plan');
          else assert.deepEqual(action, { kind: 'wait', reason: 'idle', wakeOn: 'new-goal' });
          count++;
        }
      }
    }
  }
  assert.equal(count, 54_000);
}

export async function validateLoopFixture(): Promise<void> {
  checkProgress();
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
  await validateLoopFailuresFixture();
  await validateLoopPlannerFixture();
}
