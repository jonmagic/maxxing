import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEngineEvents } from './native_events.ts';
import { openFailureHistory } from './native_failures.ts';
import { parseQueue } from './native_contracts.ts';
import {
  decodeSavedProposals, hasInvalidExpectedOutput, loopSnapshot, mergeRegressionChecks, readLandedTrailers, resetDismissedWindow, runLoop,
  singleGoalManifest, splitLoopManifest,
} from './native_loop.ts';
import { planPrompt, type ProposedGoal } from './native_planner.ts';
import type { PassRecord } from './native_planner_pass.ts';
import { computeSteeringHash, parseSteeringConfig } from './native_steering.ts';

const goal = (id: string, ...dependsOn: string[]) => ({ id, dependsOn });

function validateMalformedGateEvidence(): void {
  const state = mkdtempSync(join(tmpdir(), 'maxxing-gate-evidence-'));
  try {
    const history = openFailureHistory(state, openEngineEvents(state));
    const hash = 'd'.repeat(64);
    const bodies = ['{not json', '{"results":"nope"}', '{"results":[null]}',
      JSON.stringify({ results: [{ passed: false, stdout: 7, stderr: 'token=private-key' }] })];
    const attempts = [...bodies.map((_, i) => String(i).repeat(32)), 'e'.repeat(32)];
    for (const [i, attempt] of attempts.entries()) {
      if (i < bodies.length) {
        mkdirSync(join(state, 'evidence', attempt), { recursive: true, mode: 0o700 });
        writeFileSync(join(state, 'evidence', attempt, 'gate.json'), bodies[i]!, { mode: 0o600 });
      }
      history.record('goal', hash, { attempt, outcome: 'failed', category: 'check-failed', strategy: 'direct', timestamp: new Date().toISOString() });
      const rows = history.evidence(hash) ?? [];
      const row = rows[rows.length - 1] as { attempt: string; gate?: unknown };
      assert.equal(row.attempt, attempt);
      if (i < bodies.length) assert.equal(row.gate, 'unreadable', `malformed gate ${i} degrades to fallback evidence`);
      else assert.equal(row.gate, undefined, 'missing gate stays summary-only');
      assert.doesNotMatch(JSON.stringify(rows), /private-key/);
    }
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
}

export async function validateLoopPlannerFixture(): Promise<void> {
  validateMalformedGateEvidence();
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
  const steeringState = new Map<string, unknown>();
  let plannerCalls = 0;
  const pass = (now: number, hills: string, constraints = 'Original constraints') => runLoop([], {
    readLanded: () => new Set(),
    runGoal: () => assert.fail('Dispatched a proposal from earlier steering'),
    reportFailure(_id, error) { throw error; },
  }, {
    objective, reviewer, manifestGoals: [],
    steering: {
      root: '/fixture', configFound: true, config: parseSteeringConfig({}), protectedPaths: [],
      hills: { path: 'hills.md', text: hills, truncated: false },
      constraints: { path: 'constraints.md', text: constraints, truncated: false },
      steeringHash: computeSteeringHash({ hills, constraints }),
    },
    readTip: () => 'a'.repeat(40), readObjective: () => objective, now: () => now,
    readFailures: () => null, readState: file => steeringState.get(file), writeState: (file, value) => { steeringState.set(file, value); },
    readTree: () => ({ paths: first.editableFiles, sizes: new Map(first.editableFiles.map(path => [path, 100])) }),
    async infer() { plannerCalls++; return empty; },
  });
  for (let i = 0; i < 3; i++) await pass(i * 600_000, 'First hill');
  assert.equal((await pass(1_800_000, 'First hill')).line, 'plan skipped: empty-pass-limit');
  assert.equal((await pass(1_800_000, 'Second hill')).line, 'planned none:  Nothing timely ');
  assert.equal(plannerCalls, 4);
  steeringState.set('proposals.json', [proposal('previous-direction', [])]);
  assert.equal((await pass(1_800_001, 'Second hill', 'Revised constraints')).line, 'plan skipped: cooldown');
  assert.deepEqual(steeringState.get('proposals.json'), [needsHuman(proposal('previous-direction', []))]);
  assert.equal(plannerCalls, 4);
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
  const movedPath = root + 'from-moved-tip.ts';
  const trees = new Map([
    [view.landingTip, { paths: pinnedPaths, sizes: new Map([[pinnedPaths[0], 123]]) }],
    [movedTip, { paths: [movedPath], sizes: new Map([[movedPath, 456]]) }],
  ]);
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
      assert.deepEqual(sourcePaths, [{ path: pinnedPaths[0], bytes: 123 }]);
      assert.deepEqual(exampleChecks, first.checks);
      return empty;
    },
    now: () => 1000,
    readFailures: () => null,
    readState: () => undefined,
    writeState() {},
  }), /Planner pass became stale/);
  assert.deepEqual(events, [view.landingTip, { tree: view.landingTip, prefix: root }, 'infer', movedTip]);

  const base = { args: ['--version', '--fixture-native-loop'], expectedOutput: 'Original' };
  const reversed = { ...base, args: [...base.args].reverse() };
  const alternate = { ...base, expectedOutput: 'Alternate' };
  const regressionChecks = Object.freeze([
    { ...base, args: [...base.args] }, reversed, { ...reversed, args: [...reversed.args] }, alternate,
  ]);
  const proposals = [first, second].map(item => ({ ...item, checks: [item.checks[0], base] }));
  const repeated = Object.freeze([base, proposals[0].checks[0], base]);
  assert.deepEqual(mergeRegressionChecks(repeated, regressionChecks), [...repeated, reversed, alternate]);

  const long = '\u00e9'.repeat(128 * 1024);
  for (const [label, invalid] of [
    ['non-array', {}], ['null', null], ['present undefined', undefined], ['non-object entry', [null]],
    ['missing args', [{ expectedOutput: 'Original' }]], ['missing output', [{ args: [] }]],
    ['extra member', [{ ...base, extra: true }]], ['non-array args', [{ ...base, args: '--version' }]],
    ['non-string argument', [{ ...base, args: [1] }]], ['non-string output', [{ ...base, expectedOutput: 1 }]],
    ['too many checks', Array(1024).fill(base)], ['too many arguments', [{ ...base, args: Array(1024).fill('x') }]],
    ['argument too long', [{ ...base, args: [long] }]], ['output too long', [{ ...base, expectedOutput: long }]],
  ] as const) {
    assert.throws(() => splitLoopManifest({ ...grounding.queue, objective, regressionChecks: invalid }), undefined, label);
  }

  for (const configured of [false, true]) {
    const split = splitLoopManifest({ ...grounding.queue, objective, ...(configured ? { regressionChecks } : {}) });
    assert.deepEqual(split.regressionChecks, configured ? regressionChecks : undefined);
    assert.deepEqual(split.queue, grounding.queue);
    const manifestGoals = parseQueue(Buffer.from(JSON.stringify(split.queue))).goals;
    const state = new Map<string, unknown>();
    const landed = new Set<string>();
    const dispatches: string[] = [];
    await runLoop(split.goals, {
      readLanded: () => landed,
      runGoal(id, admitted) {
        const item = proposals.find(proposal => proposal.id === id);
        const expected = item ? [...item.checks, ...(configured ? [reversed, alternate] : [])] : first.checks;
        if (item) assert.deepEqual(admitted?.checks, expected);
        else assert.equal(admitted, undefined);
        const queue = admitted === undefined ? split.queue : { ...split.queue, goals: [admitted] };
        const dispatch = parseQueue(Buffer.from(singleGoalManifest(queue, id)));
        assert.deepEqual(dispatch.goals[0].checks, expected);
        dispatches.push(id);
        landed.add(id);
      },
      reportFailure(_id, error) { throw error; },
    }, {
      objective, reviewer, manifestGoals, regressionChecks: split.regressionChecks,
      readTip: () => view.landingTip,
      readTree: () => [],
      readObjective: () => objective,
      async infer(_route, prompt) {
        assert.deepEqual(JSON.parse(prompt).exampleChecks, [...first.checks, ...(configured ? regressionChecks : [])]);
        return JSON.stringify({ goals: proposals });
      },
      now: () => 1000,
      readFailures: () => null,
      readState: file => state.get(file),
      writeState(file, value) { state.set(file, value); },
    });
    assert.deepEqual(dispatches, ['done', first.id, second.id]);
  }

  const budgetFiles = [root + 'a-budget.ts', root + 'z-budget.ts'];
  const readOnly = root + 'b-read-only.ts';
  const filler = Array.from({ length: 400 }, (_, i) => root + `m-${i}-${'x'.repeat(160)}.ts`);
  const budgetProposal = { ...first, editableFiles: budgetFiles };
  const contextFiles = [root + 'native_planner.ts', readOnly];
  const contextProposal = { ...budgetProposal, contextFiles };
  const recoveredContext = { ...second, contextFiles };
  const recoveryPaths = [...first.editableFiles, ...contextFiles];
  const overBudget = 'editable files total more than 40000 bytes at the landing tip';
  const emptyContextProposal = { ...budgetProposal, id: 'empty-context', contextFiles: [] };
  const saved = JSON.stringify([budgetProposal, contextProposal, emptyContextProposal]);
  const decoded = decodeSavedProposals(saved);
  // Compare JSON data without requiring ordinary object prototypes from the parser.
  assert.deepEqual(JSON.parse(JSON.stringify(decoded)), [
    { ...budgetProposal, contextFiles: [] }, contextProposal, emptyContextProposal,
  ]);
  const last = (emptyPasses: number): PassRecord => ({ ...view, finishedAt: 1000, emptyPasses });
  const wake = 601000;
  // A watch can get past parked work, but must not buy an endless stream
  // of failing proposals on an unchanged tip. A new verified tip wakes it.
  {
    const state = new Map<string, unknown>();
    const parked = ['stuck-a', 'stuck-b', 'stuck-c'].map(id => goal(id));
    state.set('failures.json', Object.fromEntries(parked.map(({ id }) => [id, { count: 2, reason: 'stuck' }])));
    let calls = 0, current = view.landingTip;
    const pass = (now: number) => runLoop(parked, {
      readLanded: () => new Set(),
      runGoal(id) { assert.match(id, /^new-/); throw new Error('bad patch'); },
      reportFailure() {},
    }, {
      objective, continuous: true, watch: true, reviewer, manifestGoals: [],
      target: { scope: path => path === readOnly, checks: [['true']], workspace: true },
      readTip: () => current, readObjective: () => objective,
      readTree: () => ({ paths: [readOnly], sizes: new Map([[readOnly, 100]]) }),
      infer: async () => JSON.stringify({ goals: [{ ...first, id: `new-${++calls}`, dependsOn: [],
        editableFiles: [readOnly], contextFiles: [], checks: [] }] }),
      now: () => now, readFailures: () => JSON.stringify(state.get('failures.json')),
      readState: file => state.get(file), writeState(file, value) { state.set(file, value); },
    }, undefined, undefined, undefined, () => 1);
    for (let i = 0; i < 3; i++) await pass(i * wake);
    assert.equal(calls, 3);
    assert.equal((await pass(3 * wake)).line, 'plan skipped: empty-pass-limit');
    current = movedTip;
    await pass(3 * wake);
    assert.equal(calls, 4);
  }
  // An exhausted plan can become feasible at the same tip after a reviewed
  // change to the builder allowance. Ordinary restarts must still stay idle.
  {
    const state = new Map<string, unknown>([['planner.json', last(3)]]);
    const landed = new Set<string>();
    let calls = 0;
    const pass = (sourceBudget: number) => runLoop([], {
      readLanded: () => landed, runGoal(id) { landed.add(id); },
      reportFailure(_id, error) { throw error; },
    }, {
      objective, reviewer, manifestGoals: [],
      target: { scope: path => path === readOnly, checks: [['true']], sourceBudget },
      readTip: () => view.landingTip, readObjective: () => objective,
      readTree: () => ({ paths: [readOnly], sizes: new Map([[readOnly, 45826]]) }),
      async infer(_route, prompt) {
        calls++;
        assert.ok(prompt.includes('65536-byte'));
        return JSON.stringify({ goals: [{ ...first, id: 'expanded', dependsOn: [], editableFiles: [readOnly], contextFiles: [], checks: [] }] });
      },
      now: () => wake, readFailures: () => null, readState: file => state.get(file),
      writeState(file, value) { state.set(file, value); },
    });
    assert.equal((await pass(40000)).line, 'plan skipped: empty-pass-limit');
    await pass(65536);
    await pass(65536);
    assert.equal(calls, 1);
    assert.deepEqual([...landed], ['expanded']);
  }
  for (const workspace of [false, true]) {
    const state = new Map<string, unknown>();
    const landed = new Set<string>();
    let calls = 0;
    const run = (now: number) => runLoop([], {
      readLanded: () => landed,
      runGoal(id) { landed.add(id); },
      reportFailure(_id, error) { throw error; },
    }, {
      objective, reviewer, manifestGoals: [], target: { scope: path => path === readOnly, checks: [['true']], workspace },
      readTip: () => view.landingTip, readObjective: () => objective,
      readTree: () => ({ paths: [readOnly], sizes: new Map([[readOnly, 180_000]]) }),
      async infer(_route, prompt) {
        assert.equal(prompt.includes('40000-byte'), !workspace);
        return JSON.stringify({ goals: [{ ...first, id: `large-${++calls}`, dependsOn: [], editableFiles: [readOnly], contextFiles: [], checks: [] }] });
      },
      now: () => now, readFailures: () => null, readState: file => state.get(file),
      writeState(file, value) { state.set(file, value); },
    });
    for (let i = 0; i < 4; i++) await run(i * wake);
    assert.equal(calls, workspace ? 4 : 3);
    assert.equal(landed.size, workspace ? 4 : 0);
    assert.equal((state.get('proposals.json') as unknown[]).length, workspace ? 0 : 3);
  }
  const batch = (ids: string[]) => JSON.stringify({ goals: ids.map((id, index) =>
    ({ ...first, id, dependsOn: index === 0 ? [] : [ids[index - 1]], editableFiles: [readOnly], contextFiles: [], checks: [] })) });
  for (const ids of [['batch-a', 'batch-b'], ['batch-a', 'batch-b', 'batch-c']]) {
    const state = new Map<string, unknown>();
    const landed = new Set<string>();
    let treeReads = 0;
    const pass = runLoop([], {
      readLanded: () => landed,
      runGoal(id) { landed.add(id); },
      reportFailure(_id, error) { throw error; },
    }, {
      objective, reviewer, manifestGoals: [], target: { scope: path => path === readOnly, checks: [['true']], workspace: true },
      readTip: () => view.landingTip, readObjective: () => objective,
      readTree() {
        treeReads++;
        return { paths: [readOnly], sizes: new Map([[readOnly, 100]]) };
      },
      infer: async () => JSON.stringify({ goals: ids.map((id, i) =>
        ({ ...first, id, dependsOn: i ? [ids[i - 1]] : [], editableFiles: [readOnly], contextFiles: [], checks: [] })) }),
      now: () => wake, readFailures: () => null, readState: file => state.get(file),
      writeState(file, value) { state.set(file, value); },
    });
    if (ids.length === 2) {
      await pass;
      assert.deepEqual([...landed], ids);
    } else {
      await assert.rejects(pass, /Invalid planner reply/);
      assert.equal(landed.size, 0);
      assert.equal(state.has('admitted.json'), false);
    }
    assert.equal(treeReads, 1, 'target proposal admission reads the planner tree once for the batch');
  }
  {
    const state = new Map<string, unknown>();
    let seen: { dismissedGoalIds?: unknown; friction?: unknown; held?: unknown } | undefined;
    await assert.rejects(runLoop([], {
      readLanded: () => new Set(),
      runGoal() { assert.fail('Dispatched a dismissed goal'); },
      reportFailure(_id, error) { throw error; },
    }, {
      objective, reviewer, manifestGoals: [], target: { scope: path => path === readOnly, checks: [['true']], workspace: true },
      readTip: () => view.landingTip, readObjective: () => objective,
      readTree: () => ({ paths: [readOnly], sizes: new Map([[readOnly, 100]]) }),
      async infer(_route, prompt) {
        seen = JSON.parse(prompt);
        return batch(['dismissed-old']);
      },
      now: () => wake, readFailures: () => null, readState: file => state.get(file),
      writeState(file, value) { state.set(file, value); },
    }, undefined, undefined, {
      boundary: () => ({ stop: undefined, dismissed: new Set(['dismissed-old']), retries: new Set<string>() }),
      retry: () => undefined, async approve() { assert.fail('Unexpected approval'); },
    }), /Invalid planner reply/);
    assert.deepEqual(seen?.dismissedGoalIds, ['dismissed-old']);
    assert.deepEqual(seen?.friction, []);
    assert.deepEqual(seen?.held, []);
    assert.equal(state.has('admitted.json'), false);
    assert.equal('attention' in (seen ?? {}), false, 'attention is omitted when no hints are supplied');
  }
  const structured = [{
    id: 'rescue-a', reason: 'stale', file: '/x/private/dir/native_loop.ts', changes: 7, emptyMentions: 3,
    planningHint: `compare churn token=abc123 ${'p'.repeat(400)}`, researchHint: 'check empty mentions',
  }, { id: 'rescue-b', reason: 'quiet', file: 'a.ts', changes: -1, emptyMentions: 1.5, planningHint: 42 }];
  const lateNeglected = [
    ...Array.from({ length: 5 }, (_, index) => ({ id: `busy${index}`, reason: 'noisy', file: `busy${index}.ts`, changes: 20, emptyMentions: 1 })),
    { id: 'neglected-late', reason: 'quiet', file: 'quiet.ts', changes: 0, emptyMentions: 9 },
  ];
  assert.equal(lateNeglected.slice(0, 5).some(item => item.id === 'neglected-late'), false, 'source-order truncation drops the late neglected item');
  for (const hints of [undefined, Array.from({ length: 8 }, (_, index) => ({ id: `n${index}`, reason: `stale ${index} token=abc123 ${'x'.repeat(400)}` })), structured, lateNeglected]) {
    let seen: { attention?: Record<string, unknown>[] } | undefined;
    await assert.rejects(runLoop([], {
      readLanded: () => new Set(),
      runGoal() { assert.fail('Dispatched a dismissed goal'); },
      reportFailure(_id, error) { throw error; },
    }, {
      objective, reviewer, manifestGoals: [], target: { scope: path => path === readOnly, checks: [['true']], workspace: true },
      readTip: () => view.landingTip, readObjective: () => objective,
      readTree: () => ({ paths: [readOnly], sizes: new Map([[readOnly, 100]]) }),
      ...(hints && { readAttention: () => hints as never }),
      async infer(_route, prompt) {
        seen = JSON.parse(prompt);
        return batch(['dismissed-old']);
      },
      now: () => wake, readFailures: () => null, readState: () => undefined,
      writeState() {},
    }, undefined, undefined, {
      boundary: () => ({ stop: undefined, dismissed: new Set(['dismissed-old']), retries: new Set<string>() }),
      retry: () => undefined, async approve() { assert.fail('Unexpected approval'); },
    }), /Invalid planner reply/);
    if (!hints) assert.equal(seen && 'attention' in seen, false);
    else if (hints === lateNeglected) {
      assert.equal(seen?.attention?.length, 5);
      assert.equal(seen?.attention?.[0]?.id, 'neglected-late', 'neglected workflow is ranked first');
      assert.deepEqual(seen?.attention?.slice(1).map(item => item.id), ['busy0', 'busy1', 'busy2', 'busy3']);
    } else if (hints === structured) {
      const [a, b] = seen?.attention ?? [];
      assert.equal(seen?.attention?.length, 2);
      assert.equal(a?.file, 'private/dir/native_loop.ts');
      assert.equal(b?.file, 'a.ts');
      assert.equal(a?.changes, 7);
      assert.equal(a?.emptyMentions, 3);
      assert.ok(String(a?.planningHint).length <= 160 && !String(a?.planningHint).includes('abc123'));
      assert.equal(a?.researchHint, 'check empty mentions');
      assert.deepEqual(Object.keys(b ?? {}).sort(), ['file', 'id', 'reason'], 'invalid counters and hints are dropped');
    } else {
      assert.equal(seen?.attention?.length, 5);
      assert.deepEqual(seen?.attention?.map(item => item.id), ['n0', 'n1', 'n2', 'n3', 'n4']);
      assert.ok(seen?.attention?.every(item => String(item.reason).length <= 240 && !String(item.reason).includes('abc123') && Object.keys(item).length === 2));
    }
  }
  {
    const hillIds = ['hill-a', 'hill-b', 'hill-c', 'hill-d'];
    const run = async (history: string[], injected?: boolean) => {
      const entries = history.map((ambitionId, index) => ({
        id: `past-${index}`, ambitionId, title: 'Past', body: 'Acceptance: ok', editableFiles: [readOnly], contextFiles: [],
        checks: [{ args: ['true'], expectedOutput: '' }],
      }));
      let seen: { attention?: Record<string, unknown>[] } | undefined;
      await assert.rejects(runLoop([], {
        readLanded: () => new Set(entries.map(entry => entry.id)),
        runGoal() { assert.fail('Dispatched a landed goal'); },
        reportFailure(_id, error) { throw error; },
      }, {
        objective, reviewer, manifestGoals: [],
        target: { scope: path => path === readOnly, checks: [['true']], workspace: true, hillIds },
        readTip: () => view.landingTip, readObjective: () => objective,
        readTree: () => ({ paths: [readOnly], sizes: new Map([[readOnly, 100]]) }),
        ...(injected && { readAttention: () => [{ id: 'given', reason: 'supplied' }] }),
        async infer(_route, prompt) {
          seen = JSON.parse(prompt);
          return batch(['dismissed-old']);
        },
        now: () => wake, readFailures: () => null, readState: file => file === 'admitted.json' ? entries : undefined,
        writeState() {},
      }, undefined, undefined, {
        boundary: () => ({ stop: undefined, dismissed: new Set(['dismissed-old']), retries: new Set<string>() }),
        retry: () => undefined, async approve() { assert.fail('Unexpected approval'); },
      }), /Invalid planner reply/);
      assert.ok(seen, 'planner prompt was captured');
      return (seen as { attention?: Record<string, unknown>[] } | undefined)?.attention;
    };
    const rep = (id: string, count: number) => Array.from({ length: count }, () => id);
    const hints = await run([...rep('hill-a', 3), ...rep('hill-b', 3), ...rep('unknown-hill', 4)]);
    assert.deepEqual(hints?.map(item => item.id), ['hill-c', 'hill-d']);
    assert.match(String(hints?.[0]?.reason), /admissions/);
    assert.match(String(hints?.[0]?.planningHint), /not proof/);
    assert.match(String(hints?.[0]?.researchHint), /control/);
    assert.ok(!JSON.stringify(hints).includes('unknown-hill'), 'unknown history identifiers are never emitted');
    assert.deepEqual((await run([...rep('hill-c', 5), ...rep('hill-a', 13), ...rep('hill-b', 12)]))?.map(item => item.id), ['hill-c', 'hill-d'],
      'admissions outside the last 25 do not represent a hill');
    const sparse = await run([...rep('hill-a', 2), ...rep('hill-b', 2), ...rep('unknown-hill', 21)]);
    assert.deepEqual(sparse?.map(item => item.id), ['hill-c', 'hill-d'], 'unknown identifiers are not evidence');
    assert.ok(!JSON.stringify(sparse).includes('unknown-hill'));
    assert.deepEqual((await run(rep('hill-a', 4)))?.map(item => item.id), ['hill-b', 'hill-c', 'hill-d'],
      'few matching admissions still surface absent active hills');
    assert.deepEqual((await run(rep('unknown-hill', 3)))?.map(item => item.id), hillIds, 'only unknown admissions leave every active hill absent');
    assert.equal(await run([...rep('hill-a', 3), ...rep('hill-b', 3), ...rep('hill-c', 2), ...rep('hill-d', 2)]), undefined, 'all hills represented');
    assert.equal(await run([]), undefined, 'missing history');
    assert.deepEqual((await run(rep('hill-a', 6), true))?.map(item => item.id), ['given', 'hill-b', 'hill-c', 'hill-d'],
      'supplied file attention is merged ahead of admission-gap hints');
    assert.deepEqual((await run([...rep('hill-a', 3), ...rep('hill-b', 3), ...rep('hill-c', 2), ...rep('hill-d', 2)], true))?.map(item => item.id), ['given'],
      'supplied attention alone when every hill is represented');
    assert.ok(!JSON.stringify(await run(rep('hill-a', 6), true)).includes('unknown'), 'unknown hills stay omitted in merged hints');
  }
  {
    resetDismissedWindow();
    const tick = async (dismissed: Set<string>, proposed = 'dismissed-none') => {
      const state = new Map<string, unknown>();
      const dispatched: string[] = [];
      let seen: { dismissedGoalIds?: string[]; held?: unknown } | undefined;
      const run = runLoop([], {
        readLanded: () => new Set(dispatched),
        runGoal(id) { dispatched.push(id); },
        reportFailure(_id, error) { throw error; },
      }, {
        objective, reviewer, manifestGoals: [], target: { scope: path => path === readOnly, checks: [['true']], workspace: true },
        readTip: () => view.landingTip, readObjective: () => objective,
        readTree: () => ({ paths: [readOnly], sizes: new Map([[readOnly, 100]]) }),
        async infer(_route, prompt) {
          seen = JSON.parse(prompt);
          return batch([proposed]);
        },
        now: () => wake, readFailures: () => null, readState: file => state.get(file),
        writeState(file, value) { state.set(file, value); },
      }, undefined, undefined, {
        boundary: () => ({ stop: undefined, dismissed, retries: new Set<string>() }),
        retry: () => undefined, async approve() { assert.fail('Unexpected approval'); },
      });
      if (dismissed.has(proposed)) {
        await assert.rejects(run, /Invalid planner reply/);
        assert.deepEqual(dispatched, []);
      } else {
        await run;
        assert.deepEqual(dispatched, [proposed]);
      }
      assert.deepEqual(seen?.held, []);
      return seen?.dismissedGoalIds;
    };
    const ids = Array.from({ length: 25 }, (_, index) => `d${String(index + 1).padStart(2, '0')}`);
    const dismissed = new Set(ids);
    assert.deepEqual(await tick(dismissed), ids.slice(-20));
    dismissed.add('a-newest');
    const second = await tick(dismissed);
    assert.deepEqual(second, [...ids.slice(-19), 'a-newest']);
    assert.notDeepEqual(second, [...dismissed].sort().slice(-20), 'window is recency, not lexicographic tail');
    dismissed.add('b-newer');
    dismissed.add('c-newer');
    const third = await tick(dismissed);
    assert.deepEqual(third, [...ids.slice(-17), 'a-newest', 'b-newer', 'c-newer']);
    assert.equal(third?.includes('d01'), false);
    assert.deepEqual(await tick(dismissed, 'd01'), third);
    dismissed.delete('d01');
    assert.equal((await tick(dismissed, 'd01'))?.includes('d01'), false);
    resetDismissedWindow();
    const producerOrder = [...ids].reverse();
    assert.deepEqual(await tick(new Set(producerOrder)), producerOrder.slice(-20), 'initial window keeps producer order');
    resetDismissedWindow();
  }
  const cases: {
    name: string;
    last?: unknown;
    now?: number;
    raw?: string;
    prior?: ProposedGoal[];
    recovery?: 'admit' | 'needs-human' | 'clear';
    restored?: ProposedGoal[];
    admitted?: ProposedGoal[];
    pending?: ProposedGoal[];
    tree?: { paths: readonly string[]; sizes: ReadonlyMap<string, number> };
    pathsOnly?: readonly string[];
    budgetReason?: string | null;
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
        name, raw: JSON.stringify({ goals: [item] }), emptyPasses: admit ? 0 : 1,
        ...(admit ? { admitted: [item], line: 'plan skipped: cooldown' }
          : { pending: [item], line: 'planned 1 proposals' }),
      };
    }),
    ...([
      [budgetProposal, 40001, overBudget],
      [budgetProposal, 40000, null],
      [contextProposal, 39999, overBudget],
      [contextProposal, 39998, null],
    ] as const).map(([item, editableBytes, budgetReason]) => ({
      name: `${editableBytes} editable bytes and ${item.contextFiles?.length ?? 0} context bytes`,
      raw: JSON.stringify({ goals: [item] }), budgetReason, emptyPasses: budgetReason === null ? 0 : 1,
      tree: {
        paths: [...budgetFiles, ...contextFiles, ...filler],
        sizes: new Map<string, number>([
          [budgetFiles[0], 20000], [budgetFiles[1], editableBytes - 20000],
          ...contextFiles.map(path => [path, 1] as const),
          ...filler.map(path => [path, 1] as const),
        ]),
      },
      ...(budgetReason === null ? { admitted: [item], line: 'plan skipped: cooldown' }
        : { pending: [item], line: 'planned 1 proposals' }),
    })),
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
      pending: [missingDep], emptyPasses: 1, line: 'planned 1 proposals',
    },
    {
      name: 'protected path and its dependent need a human; nothing dispatches',
      raw: JSON.stringify({ goals: [protectedPath, second] }),
      last: last(2), pending: [protectedPath, second], emptyPasses: 3, line: 'planned 2 proposals',
    },
    {
      name: 'an unclassified saved protected proposal needs a human',
      prior: [protectedPath], recovery: 'needs-human', raw: empty,
      emptyPasses: 1, line: 'planned none:  Nothing timely ',
    },
    {
      name: 'saved legacy and context proposals recover and dispatch in order during cooldown',
      prior: [first, recoveredContext], recovery: 'admit', admitted: [first, recoveredContext],
      tree: { paths: recoveryPaths, sizes: new Map(recoveryPaths.map(path => [path, 1] as const)) },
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
    {
      name: 'an empty path-only tree grounds an empty source list', pathsOnly: [],
      raw: empty, emptyPasses: 1, line: 'planned none:  Nothing timely ',
    },
    {
      name: 'path-only tree cannot ground the prompt', pathsOnly: pinnedPaths,
      error: /Planner tree requires landing-tip byte counts/,
    },
    {
      name: 'path-only tree cannot admit a saved over-budget proposal', pathsOnly: budgetFiles,
      prior: [budgetProposal], last: last(0), error: /Planner tree requires landing-tip byte counts/,
    },
    {
      name: 'a saved proposal cannot omit the size of a listed editable path',
      tree: { paths: budgetFiles, sizes: new Map([[budgetFiles[0], 20000]]) },
      prior: [budgetProposal], last: last(0), error: /Missing landing-tip byte count for .*z-budget\.ts/,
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
      raw: JSON.stringify({ goals: [second] }), pending: [second], emptyPasses: 1, line: 'planned 1 proposals',
    },
    { name: 'cooldown skips', last: last(2), now: wake - 1, line: 'plan skipped: cooldown' },
    { name: 'three empty passes skip after cooldown', last: last(3), line: 'plan skipped: empty-pass-limit' },
    ...[
      ['malformed record', 'not-a-record'],
      ['missing fields', { ambitionHash: view.ambitionHash }],
      ['non-finite finishedAt', { ...last(2), finishedAt: null }],
      ['non-integer emptyPasses', { ...last(2), emptyPasses: 1.5 }],
      ['negative emptyPasses', { ...last(2), emptyPasses: -1 }],
    ].map(([reason, record]) => ({
      name: `${reason} in planner.json is ignored and planning proceeds`,
      last: record, now: wake - 1, raw: empty, emptyPasses: 1, line: 'planned none:  Nothing timely ',
    })),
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
      language: 'typescript', editableFiles: item.editableFiles, contextFiles: item.contextFiles ?? [], checks: item.checks,
      dependsOn: item.dependsOn,
    });
    const restored = (test.restored ?? []).map(contractFor);
    const contracts = (test.admitted ?? []).map(contractFor);
    const recovered = test.recovery === 'admit';
    const retained = recovered || test.recovery === 'clear' ? []
      : test.recovery === 'needs-human' ? test.prior?.map(needsHuman) : test.prior;
    if (test.last) state.set('planner.json', test.last);
    if (test.prior) state.set('proposals.json', recovered ? JSON.stringify(test.prior) : test.prior);
    if (test.restored) state.set('admitted.json', restored);
    const planner: NonNullable<Parameters<typeof runLoop>[2]> = {
      objective: parsedObjective,
      ambitionId: test.ambitionId,
      reviewer,
      manifestGoals: [],
      readTip: () => calls > 0 ? test.afterTip ?? view.landingTip : view.landingTip,
      readTree(request) {
        assert.deepEqual(request, { tree: view.landingTip, prefix: root }, test.name);
        return test.tree ?? test.pathsOnly ?? { paths: [], sizes: new Map() };
      },
      readObjective() {
        objectiveReads++;
        return calls > 0 ? test.afterObjective ?? currentObjective : currentObjective;
      },
      async infer(route, prompt) {
        calls++;
        assert.deepEqual(route, reviewer, test.name);
        if (test.tree) {
          const { sourcePaths }: { sourcePaths: { path: string; bytes: number }[] } = JSON.parse(prompt);
          assert.deepEqual(sourcePaths.slice(0, 2), [
            { path: budgetFiles[0], bytes: 20000 }, { path: readOnly, bytes: 1 },
          ], test.name);
          assert.ok(!sourcePaths.some(({ path }) => path === budgetFiles[1]), test.name);
          if (test.budgetReason === null && !test.admitted?.[0]?.contextFiles?.length) {
            const { sizes } = test.tree;
            const editableBytes = budgetProposal.editableFiles.reduce(
              (total, path) => total + (sizes.get(path) ?? assert.fail(`Missing fixture size for ${path}`)), 0,
            );
            assert.equal(editableBytes, 40000, test.name);
            assert.ok(!budgetProposal.editableFiles.includes(readOnly), test.name);
            assert.equal(editableBytes + (sizes.get(readOnly) ?? assert.fail('Missing read-only size')), 40001, test.name);
          }
        } else {
          assert.equal(prompt, planPrompt({
            objective, existingIds: [...existingIds, ...restored.map(item => item.id), ...(retained ?? []).map(item => item.id)],
            recentLandings: ['done', ...restored.map(item => item.id), 'free'], friction: [],
          }), test.name);
        }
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
        const value = state.get(file);
        return file === 'proposals.json' && typeof value === 'string' ? decodeSavedProposals(value) : value;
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
        ? ['proposals.json', 'planner.json', ...(newAdmission ? ['admitted.json', 'planner.json'] : []), 'proposals.json']
        : passed ? ['planner.json'] : []),
    ], test.name);
    assert.deepEqual(state.get('planner.json'), passed
      ? { ...view, finishedAt: start + 10, emptyPasses: test.emptyPasses } : test.last, test.name);
    const pending = (test.pending ?? []).map(needsHuman);
    assert.deepEqual(state.get('proposals.json'), proposed
      ? [...(retained ?? []), ...pending.map(item => test.budgetReason
        ? { ...item, detail: test.budgetReason } : item)] : retained, test.name);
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
