import { deepStrictEqual, notStrictEqual } from 'node:assert/strict';
import { nextAction, reconcile } from './native_scheduler.ts';
import type { Action, Snapshot, Task, TaskState } from './native_scheduler.ts';

function task(id: string, state: TaskState, ...dependsOn: string[]): Task {
  return { id, state, dependsOn, rounds: 1, maxRounds: 3 };
}

function freezeTasks(tasks: readonly Task[]): void {
  for (const entry of tasks) {
    Object.freeze(entry.dependsOn);
    Object.freeze(entry);
  }
  Object.freeze(tasks);
}

export function validateSchedulerFixture(): void {
  const base: Snapshot = {
    tasks: [], slots: 2, running: 0, tipHealthy: true, paused: false, plannerAllowed: true,
  };
  const ready = task('ready', 'ready');
  const landed = task('landed', 'landed');
  const parked = task('parked', 'parked');
  const running = task('running', 'running');
  const idle: Action = { kind: 'wait', reason: 'idle', wakeOn: 'new-goal' };
  const inFlight: Action = { kind: 'wait', reason: 'in-flight', wakeOn: 'task-progress' };
  const plan: Action = { kind: 'plan' };
  const noSlot: Action = { kind: 'wait', reason: 'no-slot', wakeOn: 'slot-released' };
  const cases: [string, Snapshot, Action][] = [
    ['pause takes precedence over repair, capacity and dispatch',
      { ...base, paused: true, tipHealthy: false, running: 2, tasks: [ready] },
      { kind: 'wait', reason: 'paused', wakeOn: 'resume' }],
    ['repair takes precedence over capacity and dispatch',
      { ...base, tipHealthy: false, running: 2, tasks: [ready] }, { kind: 'repair' }],
    ['full capacity blocks dispatch', { ...base, running: 2, tasks: [ready] }, noSlot],
    ['zero slots block planning', { ...base, slots: 0 }, noSlot],
    ['dispatch first eligible task in snapshot order', { ...base, running: 1, tasks: [
      task('waiting', 'waiting', 'landed'),
      task('missing-dep', 'ready', 'unknown'),
      task('parked-dep', 'ready', 'parked'),
      task('unfinished-dep', 'ready', 'landed', 'running'),
      task('z-first', 'ready', 'landed', 'also-landed'),
      ready, running, landed, task('also-landed', 'landed'), parked,
    ] }, { kind: 'dispatch', taskId: 'z-first' }],
    ['dispatch with no dependencies and planning disabled',
      { ...base, plannerAllowed: false, tasks: [ready] }, { kind: 'dispatch', taskId: 'ready' }],
    ['plan with no tasks', { ...base }, plan],
    ['idle when planning is disabled', { ...base, plannerAllowed: false }, idle],
    ['a blocked ready task prevents planning',
      { ...base, tasks: [task('blocked', 'ready', 'unknown')] }, idle],
    ['a running task prevents planning even with a free slot',
      { ...base, running: 1, tasks: [running] }, inFlight],
    ['waiting on a dependency that can still land prevents planning', { ...base, tasks: [
      task('dependent', 'waiting', 'pending'), task('pending', 'waiting', 'unblocked'),
      task('unblocked', 'waiting', 'landed'), landed,
    ] }, inFlight],
    ['a waiting chain on a running task waits for progress', { ...base, running: 1, tasks: [
      task('dependent', 'waiting', 'running'), running,
    ] }, inFlight],
    ['a running task alongside a parked blocker still waits for progress',
      { ...base, running: 1, tasks: [running, task('stuck', 'waiting', 'parked'), parked] }, inFlight],
    ['parked or unknown blockers without running work need new goals',
      { ...base, plannerAllowed: false, tasks: [
        task('a', 'waiting', 'parked'), task('b', 'ready', 'unknown'), parked,
      ] }, idle],
    ['waiting cycles without planning need new goals',
      { ...base, plannerAllowed: false, tasks: [task('a', 'waiting', 'b'), task('b', 'waiting', 'a')] },
      idle],
    ['waiting dependencies blocked by unknown or parked tasks allow planning', { ...base, tasks: [
      task('a', 'waiting', 'b'), task('b', 'waiting', 'unknown', 'landed'),
      task('c', 'waiting', 'd'), task('d', 'waiting', 'parked'), parked, landed,
    ] }, plan],
    ['waiting cycles allow planning even with a landed prerequisite', { ...base, tasks: [
      task('a', 'waiting', 'b'), task('b', 'waiting', 'a', 'landed'),
      task('self', 'waiting', 'self'), landed,
    ] }, plan],
    ['unknown, parked and already landed dependencies do not prevent planning',
      { ...base, tasks: [task('blocked', 'waiting', 'unknown', 'parked', 'landed'),
        task('unblocked', 'waiting', 'landed'), parked, landed] }, plan],
  ];

  for (const [label, snapshot, expected] of cases) {
    const before = structuredClone(snapshot);
    freezeTasks(snapshot.tasks);
    Object.freeze(snapshot);
    deepStrictEqual(nextAction(snapshot), expected, label);
    deepStrictEqual(snapshot, before, `${label}: snapshot changed`);
  }

  const newlyLanded = task('newly-landed', 'ready');
  const confirmed = task('confirmed', 'waiting', 'unknown');
  const unblocked = {
    ...task('unblocked', 'waiting', 'newly-landed', 'landed', 'confirmed'),
    waitingReason: 'dependencies',
  };
  const noDeps = task('no-deps', 'waiting');
  const blocked = task('blocked', 'waiting', 'landed', 'running');
  const parkedDep = task('parked-dep', 'waiting', 'parked');
  const unknownDep = task('unknown-dep', 'waiting', 'unknown');
  const tasks = [
    unblocked, noDeps, blocked, parkedDep, unknownDep, newlyLanded, confirmed,
    landed, running, parked, ready,
  ];
  const landedIds = new Set(['newly-landed', 'confirmed', 'running', 'parked', 'unknown']);
  const before = structuredClone(tasks);
  const idsBefore = new Set(landedIds);
  freezeTasks(tasks);
  const result = reconcile(tasks, landedIds);
  notStrictEqual(result, tasks);
  deepStrictEqual(result, [
    { ...unblocked, state: 'ready' }, { ...noDeps, state: 'ready' }, blocked, parkedDep, unknownDep,
    { ...newlyLanded, state: 'landed' }, { ...confirmed, state: 'landed' },
    landed, running, parked, ready,
  ]);
  deepStrictEqual(tasks, before, 'reconcile changed the input tasks');
  deepStrictEqual(landedIds, idsBefore, 'reconcile changed the landed IDs');
}
