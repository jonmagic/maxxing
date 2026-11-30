import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseQueue } from './native_contracts.ts';
import {
  finishLoop, hasInvalidExpectedOutput, loopSnapshot, parseFailures, readLandedTrailers, recordFailure,
  runLoop, singleGoalManifest, splitLoopManifest,
} from './native_loop.ts';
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
  await validateFailures();
  await validatePlannerLoop();
}

async function validateFailures(): Promise<void> {
  const absent = Object.freeze(parseFailures(null));
  assert.deepEqual(absent, {});
  const once = Object.freeze(recordFailure(absent, '__proto__', 'original', false));
  const short = 'x'.repeat(999);
  assert.deepEqual(recordFailure(once, '__proto__', '\u{1f600}' + short, true),
    { ['__proto__']: { count: 1, reason: short } });
  assert.deepEqual(once, { ['__proto__']: { count: 1, reason: 'original' } });
  assert.deepEqual(parseFailures(JSON.stringify(once)), once);
  assert.deepEqual(parseFailures('{"max":{"count":9007199254740991,"reason":""}}'),
    { max: { count: Number.MAX_SAFE_INTEGER, reason: '' } });

  const ids = ['retry', 'miss'];
  const goals = ids.map(id => goal(id));
  const suffix = '\u00e9'.repeat(498) + '\u{1f600}';
  assert.equal(Buffer.byteLength(suffix, 'utf8'), 1000);
  const missing = 'goal did not land on main';
  const first = { retry: { count: 1, reason: 'first' }, miss: { count: 1, reason: missing } };
  const second = { retry: { count: 2, reason: suffix }, miss: { count: 2, reason: missing } };
  const withoutRetry = { miss: second.miss };
  const missFriction = { id: 'miss', reason: missing };
  const both = [{ id: 'retry', reason: suffix }, missFriction];
  const files = new Map<string, string>();
  const readFailures = () => files.get('failures.json') ?? null;
  const cases = [
    ['first', ids, first, [{ retry: first.retry }, first], []],
    ['prefix\u{1f600}' + suffix, ids, second, [{ retry: second.retry, miss: first.miss }, second], both],
    ['must not dispatch', [], second, [], both],
    [null, ['retry'], withoutRetry, [], [missFriction]],
  ] as const;
  for (const [index, [reason, expectedDispatches, saved, expectedWrites, friction]] of cases.entries()) {
    if (reason === null) files.set('failures.json', JSON.stringify(withoutRetry));
    const landed = new Set<string>();
    const dispatches: string[] = [];
    const writes: unknown[] = [];
    let calls = 0;
    assert.deepEqual(await runLoop(goals, {
      readLanded: () => landed,
      runGoal(id) {
        dispatches.push(id);
        if (id === 'retry') {
          if (reason !== null) throw new Error(reason);
          landed.add(id);
        }
      },
      reportFailure() {},
    }, {
      objective: 'Refresh the guide',
      reviewer: { provider: 'copilot', model: 'fixture-reviewer', effort: 'medium' },
      manifestGoals: [],
      readTip: () => String(index).repeat(40),
      readTree: () => [],
      readObjective: () => 'Refresh the guide',
      async infer(_route, prompt) {
        calls++;
        assert.deepEqual(JSON.parse(prompt).friction, friction);
        return '{"goals":[],"reason":"fixture"}';
      },
      now: () => 1000 + index * 600000,
      readFailures,
      readState(file) {
        const raw = files.get(file);
        return raw === undefined ? undefined : JSON.parse(raw);
      },
      writeState(file, value) {
        const raw = JSON.stringify(value);
        files.set(file, raw);
        if (file === 'failures.json') writes.push(JSON.parse(raw));
      },
    }), { line: 'planned none: fixture', status: 1 });
    assert.equal(calls, 1);
    assert.deepEqual(dispatches, expectedDispatches);
    assert.deepEqual(writes, expectedWrites);
    assert.deepEqual(parseFailures(readFailures()), saved);
  }

  for (const raw of [
    '{', 'null', '[]', '1', 'true', '"text"',
    ...[null, [], 1, {}, { count: 1 }, { reason: '' }, { count: 1, reason: 7 }, { count: 1, reason: suffix + 'x' },
      ...[0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1].map(count => ({ count, reason: '' })),
    ].map(entry => JSON.stringify({ retry: entry })),
  ]) {
    files.set('failures.json', raw);
    await assert.rejects(runLoop(goals, {
      readLanded() { assert.fail('Read landing state after damaged failure state'); },
      runGoal() { assert.fail('Dispatched after damaged failure state'); },
      reportFailure() { assert.fail('Reported a goal failure without dispatch'); },
    }, undefined, {
      readFailures,
      readState() { assert.fail('Read other state after damaged failure state'); },
      writeState() { assert.fail('Wrote state after damaged failure state'); },
    }), /Invalid failures\.json/);
  }
}

async function validatePlannerLoop(): Promise<void> {
  const objective = ' Refresh the guide \u00e9 ';
  const queueSettings = {
    openAiCallsPerDay: 2,
    openAiBuilder: { provider: 'openai', model: 'gpt-5.3-codex', effort: 'medium' },
    copilotBuilder: { provider: 'copilot', model: 'gpt-5.2-codex', effort: 'medium' },
    copilotReviewer: { provider: 'copilot', model: 'gpt-5.3-codex', effort: 'medium' },
  };
  const manifest = { objective, ...queueSettings, goals: [{ id: 'done' }, { id: 'bad' }, { id: 'miss' }, { id: 'free' }] };
  const { goals, objective: parsedObjective, queue } = splitLoopManifest(manifest);
  assert.equal(parsedObjective, objective);
  assert.deepEqual(queue, { ...queueSettings, goals: manifest.goals });
  assert.equal(loopSnapshot(goals, new Set(), new Set(), parsedObjective).plannerAllowed, true);
  const existingIds = ['done', 'bad', 'miss', 'free'];
  const root = 'implementations/typescript/src/Maxxing/';
  const proposal = (id: string, dependsOn: string[]): ProposedGoal => ({
    id, title: 'Refresh docs', acceptance: 'Examples work', nonGoals: ['No API changes'],
    dependsOn, whyNow: 'Guide is out of date', editableFiles: [root + 'native_loop.ts'],
    checks: [
      { args: ['--version'], expectedOutput: 'maxxing-typescript 0.1.0' },
      { args: ['--fixture-native-planner'], expectedOutput: 'PASS TypeScriptNativePlanner' },
    ],
  });
  const first = proposal('first-proposal', ['done']);
  const second = proposal('second-proposal', [first.id]);
  const atOutputLimit = '\u00e9'.repeat(100);
  for (const [expectedOutput, invalid] of [
    [' ', false], [' ' + atOutputLimit, true], [atOutputLimit + '\n', true],
  ] as const) {
    assert.equal(hasInvalidExpectedOutput([{ ...first.checks[0], expectedOutput }]), invalid);
  }
  const prior = { ...proposal('earlier-proposal', []), reason: 'needs-human' };
  const needsHuman = (item: ProposedGoal) => ({ ...item, reason: 'needs-human' });
  const protectedPath = { ...first, editableFiles: [root + 'main.ts'] };
  const outsidePath = { ...second, editableFiles: ['README.md'] };
  const invalidChecks = { ...first, checks: [{ args: [1], expectedOutput: 'invalid' }] };
  const missingDep = { ...second, dependsOn: ['missing'] };
  const pair = JSON.stringify({ goals: [first, second] });
  const empty = JSON.stringify({ goals: [], reason: ' Nothing timely ' });
  const reviewer = { provider: 'copilot', model: 'fixture-reviewer', effort: 'medium' } as const;
  const view = {
    ambitionHash: createHash('sha256').update(Buffer.from(objective, 'utf8')).digest('hex'),
    landingTip: 'a'.repeat(40),
  };
  const grounding = splitLoopManifest({
    objective, ...queueSettings, goals: [{
      id: 'done', ambitionId: 'guide-refresh', title: first.title, body: first.acceptance,
      language: 'typescript', editableFiles: first.editableFiles, contextFiles: [], checks: first.checks,
    }],
  });
  const movedTip = 'b'.repeat(40);
  const pinnedPaths = [root + 'from-pinned-tip.ts'];
  const trees = new Map([[view.landingTip, pinnedPaths], [movedTip, [root + 'from-moved-tip.ts']]]);
  const events: unknown[] = [];
  let tip = view.landingTip;
  await assert.rejects(runLoop(grounding.goals, {
    readLanded(pinned) {
      assert.equal(pinned, view.landingTip);
      tip = movedTip;
      return new Set(['done']);
    },
    runGoal(id) { assert.fail(`Dispatched already landed goal ${id}`); },
    reportFailure(_id, error) { throw error; },
  }, {
    objective, reviewer, manifestGoals: parseQueue(Buffer.from(JSON.stringify(grounding.queue))).goals,
    readTip() { events.push(tip); return tip; },
    readTree(request) {
      events.push(request);
      return trees.get(request.tree) ?? assert.fail('Unexpected tree');
    },
    readObjective: () => objective,
    async infer(_route, prompt) {
      events.push('infer');
      const { sourcePaths, exampleChecks } = JSON.parse(prompt);
      assert.deepEqual(sourcePaths, pinnedPaths);
      assert.deepEqual(exampleChecks, first.checks);
      return empty;
    },
    now: () => 1000,
    readFailures: () => null,
    readState: () => undefined,
    writeState() {},
  }), /Planner pass became stale/);
  assert.deepEqual(events, [view.landingTip, { tree: view.landingTip, prefix: root }, 'infer', movedTip]);

  const last = (emptyPasses: number): PassRecord => ({ ...view, finishedAt: 1000, emptyPasses });
  const wake = 601000;
  const cases: {
    name: string;
    last?: PassRecord;
    now?: number;
    raw?: string;
    prior?: ProposedGoal[];
    recovery?: 'admit' | 'needs-human' | 'clear';
    restored?: ProposedGoal[];
    admitted?: ProposedGoal[];
    pending?: ProposedGoal[];
    ambitionId?: string;
    planningObjective?: string;
    afterTip?: string;
    afterObjective?: string;
    interruptRecord?: boolean;
    emptyPasses?: number;
    line?: string;
    error?: RegExp;
  }[] = [
    {
      name: 'admitted proposals dispatch in dependency order in the same run', last: last(2), raw: pair,
      prior: [prior], admitted: [first, second], ambitionId: 'approved-guide',
      emptyPasses: 0, line: 'plan skipped: cooldown',
    },
    ...([
      ['empty expected output needs a human', [''], false],
      ['201 UTF-8 bytes in the second check needs a human', [first.checks[0].expectedOutput, atOutputLimit + 'x'], false],
      ['exactly 200 UTF-8 bytes is admitted', [atOutputLimit], true],
    ] as const).map(([name, outputs, admit]) => {
      const item = { ...first, checks: outputs.map((expectedOutput, i) => ({ ...first.checks[i], expectedOutput })) };
      return {
        name, raw: JSON.stringify({ goals: [item] }), emptyPasses: 0,
        ...(admit ? { admitted: [item], line: 'plan skipped: cooldown' }
          : { pending: [item], line: 'planned 1 proposals' }),
      };
    }),
    {
      name: 'bounded proposal admits but out-of-scope path needs a human',
      raw: JSON.stringify({ goals: [first, outsidePath] }),
      admitted: [first], pending: [outsidePath], emptyPasses: 0, line: 'plan skipped: cooldown',
    },
    {
      name: 'unknown dependency needs a human while an independent bounded proposal is admitted',
      raw: JSON.stringify({ goals: [first, missingDep] }),
      admitted: [first], pending: [missingDep], emptyPasses: 0, line: 'plan skipped: cooldown',
    },
    {
      name: 'unknown dependency alone needs a human; nothing dispatches',
      raw: JSON.stringify({ goals: [missingDep] }),
      pending: [missingDep], emptyPasses: 0, line: 'planned 1 proposals',
    },
    {
      name: 'protected path and its dependent need a human; nothing dispatches',
      raw: JSON.stringify({ goals: [protectedPath, second] }),
      pending: [protectedPath, second], emptyPasses: 0, line: 'planned 2 proposals',
    },
    {
      name: 'an unclassified saved protected proposal needs a human',
      prior: [protectedPath], recovery: 'needs-human', raw: empty,
      emptyPasses: 1, line: 'planned none:  Nothing timely ',
    },
    {
      name: 'a recorded pass interrupted before admission recovers and dispatches during cooldown',
      prior: [first, second], recovery: 'admit', admitted: [first, second],
      last: last(0), now: wake - 1, line: 'plan skipped: cooldown',
    },
    {
      name: 'matching startup record cannot admit saved proposals after the approved objective changes',
      prior: [first], recovery: 'needs-human', planningObjective: 'A new objective',
      last: last(0), now: wake - 1, line: 'plan skipped: cooldown',
    },
    {
      name: 'empty pass runs at the cooldown boundary', last: last(2), raw: empty,
      prior: [prior], emptyPasses: 3, line: 'planned none:  Nothing timely ',
    },
    ...[
      ['different objective', {
        ...last(0), ambitionHash: createHash('sha256').update('Previous objective').digest('hex'),
      }],
      ['different tip', { ...last(0), landingTip: 'b'.repeat(40) }],
      ['no pass record', undefined],
    ].map(([reason, record]) => ({
      name: `saved bounded proposal with ${reason} needs a human`,
      last: typeof record === 'object' ? record : undefined,
      prior: [first], recovery: 'needs-human' as const, ambitionId: 'approved-guide',
      raw: empty, emptyPasses: 1, line: 'planned none:  Nothing timely ',
    })),
    {
      name: 'saved proposal is cleared after its admitted contract was already written and landed',
      prior: [first], restored: [first], recovery: 'clear',
      last: last(0), now: wake - 1, line: 'plan skipped: cooldown',
    },
    {
      name: 'pending human review reserves its ID from a later bounded proposal',
      prior: [needsHuman(protectedPath)],
      raw: JSON.stringify({ goals: [first] }), emptyPasses: 1, error: /Invalid planner reply/,
    },
    {
      name: 'pending human review does not satisfy a dependency for admission',
      prior: [needsHuman(protectedPath)],
      raw: JSON.stringify({ goals: [second] }), pending: [second], emptyPasses: 0, line: 'planned 1 proposals',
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
    ...[
      { editableFiles: undefined },
      { checks: undefined },
      { editableFiles: undefined, checks: undefined },
    ].map(fields => ({
      name: `proposal missing ${Object.keys(fields).join(' and ')} is rejected`,
      raw: JSON.stringify({ goals: [{ ...first, ...fields }] }),
      emptyPasses: 1, error: /Invalid planner reply/,
    })),
    {
      name: 'interruption before recording a pass retains its proposals for human review on restart',
      raw: JSON.stringify({ goals: [first, outsidePath] }), interruptRecord: true,
    },
    {
      name: 'invalid checks reject the proposal',
      raw: JSON.stringify({ goals: [invalidChecks] }), emptyPasses: 1, error: /Invalid planner reply/,
    },
    {
      name: 'invalid checks are rejected even on a protected path',
      raw: JSON.stringify({ goals: [{ ...protectedPath, checks: invalidChecks.checks }] }),
      emptyPasses: 1, error: /Invalid planner reply/,
    },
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
    let currentObjective = objective;
    let interruptRecord = test.interruptRecord;
    const landed = new Set(['done', ...(test.restored ?? []).map(item => item.id)]);
    const dispatches: string[] = [];
    const failed: string[] = [];
    const reads: string[] = [];
    const writes: string[] = [];
    const state = new Map<string, unknown>();
    const contractFor = (item: ProposedGoal) => ({
      id: item.id, ambitionId: test.ambitionId ?? 'guide-refresh', title: item.title,
      body: 'Acceptance: Examples work\n\nNon-goals:\n- No API changes\n\nWhy now: Guide is out of date',
      language: 'typescript', editableFiles: item.editableFiles, contextFiles: [], checks: item.checks,
      dependsOn: item.dependsOn,
    });
    const restored = (test.restored ?? []).map(contractFor);
    const contracts = (test.admitted ?? []).map(contractFor);
    const recovered = test.recovery === 'admit';
    const retained = recovered || test.recovery === 'clear' ? []
      : test.recovery === 'needs-human' ? test.prior?.map(needsHuman) : test.prior;
    if (test.last) state.set('planner.json', test.last);
    if (test.prior) state.set('proposals.json', test.prior);
    if (test.restored) state.set('admitted.json', restored);
    const planner: NonNullable<Parameters<typeof runLoop>[2]> = {
      objective: parsedObjective,
      ambitionId: test.ambitionId,
      reviewer,
      manifestGoals: [],
      readTip: () => calls > 0 ? test.afterTip ?? view.landingTip : view.landingTip,
      readTree: () => [],
      readObjective() {
        objectiveReads++;
        return calls > 0 ? test.afterObjective ?? currentObjective : currentObjective;
      },
      async infer(route, prompt) {
        calls++;
        assert.deepEqual(route, reviewer, test.name);
        assert.equal(prompt, planPrompt({
          objective, existingIds: [...existingIds, ...restored.map(item => item.id), ...(retained ?? []).map(item => item.id)],
          recentLandings: ['done', ...restored.map(item => item.id), 'free'], friction: [],
        }), test.name);
        assert.notEqual(test.raw, undefined, test.name);
        now += 10;
        return test.raw ?? assert.fail('Unexpected inference');
      },
      now: () => now,
      readFailures() {
        reads.push('failures.json');
        return state.has('failures.json') ? JSON.stringify(state.get('failures.json')) : null;
      },
      readState(file) {
        reads.push(file);
        return state.get(file);
      },
      writeState(file, value) {
        if (file === 'planner.json' && interruptRecord) {
          interruptRecord = false;
          throw new Error('Interrupted planner record write');
        }
        writes.push(file);
        state.set(file, JSON.parse(JSON.stringify(value)));
      },
    };
    const result = runLoop(goals, {
      async readLanded(tip, ids) {
        assert.equal(tip, view.landingTip, test.name);
        async function* history() {
          yield Buffer.from([...landed].join('\0'));
        }
        return readLandedTrailers(history(), ids);
      },
      runGoal(id, admitted) {
        dispatches.push(id);
        if (id === 'bad') throw new Error('rejected');
        const expected = contracts.find(contract => contract.id === id);
        if (expected) {
          const { dependsOn, ...contract } = expected;
          assert.ok(dependsOn.every(dep => landed.has(dep)), test.name);
          assert.deepEqual(admitted, contract, test.name);
          const dispatch = singleGoalManifest({ ...queue, goals: [admitted ?? {}] }, id);
          const parsed = parseQueue(Buffer.from(dispatch));
          assert.equal(parsed.openAiCallsPerDay, queueSettings.openAiCallsPerDay, test.name);
          assert.deepEqual(parsed.goals, [contract], test.name);
          landed.add(id);
        } else {
          assert.equal(admitted, undefined, test.name);
          if (id === 'free') {
            landed.add(id);
            currentObjective = test.planningObjective ?? currentObjective;
          }
        }
      },
      reportFailure(id) {
        failed.push(id);
      },
    }, planner);
    if (test.interruptRecord) {
      await assert.rejects(result, /Interrupted planner record write/, test.name);
      assert.deepEqual(writes, ['failures.json', 'failures.json', 'proposals.json'], test.name);
      assert.deepEqual(state.get('proposals.json'), [first, outsidePath], test.name);
      assert.equal(state.has('planner.json'), false, test.name);
      assert.equal(state.has('admitted.json'), false, test.name);
      assert.deepEqual(await runLoop(goals, {
        readLanded: () => new Set(existingIds),
        runGoal(id) { assert.fail(`Dispatched ${id} without a matching pass record`); },
        reportFailure(_id, error) { throw error; },
      }, {
        ...planner,
        async infer(_route, prompt) {
          assert.deepEqual(JSON.parse(prompt).existingIds, [...existingIds, first.id, outsidePath.id], test.name);
          assert.deepEqual(state.get('proposals.json'), [first, outsidePath].map(needsHuman), test.name);
          return empty;
        },
      }), { line: 'planned none:  Nothing timely ', status: 0 }, test.name);
      assert.deepEqual(writes, ['failures.json', 'failures.json', 'proposals.json', 'proposals.json', 'planner.json'], test.name);
      assert.equal(state.has('admitted.json'), false, test.name);
      continue;
    }
    if (test.error) await assert.rejects(result, test.error, test.name);
    else assert.deepEqual(await result, { line: test.line, status: 1 }, test.name);

    const passed = test.emptyPasses !== undefined;
    assert.equal(calls, passed ? 1 : 0, test.name);
    assert.deepEqual(dispatches, ['bad', 'miss', 'free', ...contracts.map(item => item.id)], test.name);
    assert.deepEqual(failed, ['bad', 'miss'], test.name);
    const newAdmission = !recovered && test.admitted !== undefined;
    assert.equal(objectiveReads, calls + (recovered || newAdmission ? 2 : 1), test.name);
    const proposed = newAdmission || test.pending !== undefined;
    assert.deepEqual(reads, [
      'failures.json', 'admitted.json', 'proposals.json', 'planner.json',
      ...(recovered || newAdmission ? ['proposals.json', 'planner.json'] : []),
    ], test.name);
    assert.deepEqual(writes, [
      'failures.json', 'failures.json',
      ...(recovered ? ['admitted.json', 'proposals.json'] : test.recovery ? ['proposals.json'] : []),
      ...(proposed
        ? ['proposals.json', 'planner.json', ...(newAdmission ? ['admitted.json'] : []), 'proposals.json']
        : passed ? ['planner.json'] : []),
    ], test.name);
    assert.deepEqual(state.get('planner.json'), passed
      ? { ...view, finishedAt: start + 10, emptyPasses: test.emptyPasses } : test.last, test.name);
    assert.deepEqual(state.get('proposals.json'), proposed
      ? [...(retained ?? []), ...(test.pending ?? []).map(needsHuman)] : retained, test.name);
    assert.deepEqual(state.get('admitted.json'), test.admitted || test.restored ? [...restored, ...contracts] : undefined, test.name);
    if (test.admitted) {
      let replayed = false;
      await assert.rejects(runLoop(goals, {
        readLanded(_tip, ids) {
          assert.deepEqual([...ids], [...existingIds, ...contracts.map(item => item.id)], test.name);
          return new Set(ids);
        },
        runGoal(id) {
          assert.fail(`Dispatched already landed goal ${id}`);
        },
        reportFailure(_id, error) {
          throw error;
        },
      }, {
        ...planner,
        now: () => now + wake,
        async infer(_route, prompt) {
          replayed = true;
          assert.deepEqual(JSON.parse(prompt).existingIds, [
            ...existingIds, ...contracts.map(item => item.id),
            ...(retained ?? []).map(item => item.id), ...(test.pending ?? []).map(item => item.id),
          ]);
          return JSON.stringify({ goals: [first] });
        },
      }), /Invalid planner reply/, test.name);
      assert.equal(replayed, true, test.name);
      assert.deepEqual(state.get('admitted.json'), contracts, test.name);
    }
    assert.deepEqual(goals, existingIds.map(id => goal(id)), test.name);
    assert.deepEqual(queue, { ...queueSettings, goals: existingIds.map(id => ({ id })) }, test.name);
    assert.deepEqual(manifest, { objective, ...queueSettings, goals: existingIds.map(id => ({ id })) }, test.name);
  }
}
