import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandStalledError } from './native_command.ts';
import { requestGoalRetry } from './native_actions.ts';
import { openEngineEvents } from './native_events.ts';
import { BudgetExhausted, EngineFailure, goalAttempts, openFailureHistory } from './native_failures.ts';
import { NativeInferenceError } from './native_inference.ts';
import { isActiveWatch, parseFailures, recordFailure, repositoryLoopState, runLoop, watchRepository } from './native_loop.ts';
import { openOperatorGate } from './native_operator_gate.ts';
import { readEvents } from './native_operator_state.ts';
import { buildOperatorStatus } from './native_status.ts';
import { runLandingHandoff } from './native_target_loop.ts';

const goal = (id: string, ...dependsOn: string[]) => ({ id, dependsOn });

export async function validateLoopFailuresFixture(): Promise<void> {
  // The last transport error and the counted candidate are independent.
  // A new dispatch cannot inherit or double-count the previous rejection.
  for (const cause of ['budget-exhausted', 'network'] as const) {
    let saved: string | null = null;
    let builds = 0, dispatches = 0;
    for (const expected of [0, 1, 1, 2, 2]) {
      const result = await runLoop([goal('repair')], {
        readLanded: () => new Set(),
        runGoal() {
          dispatches++;
          const attempt = goalAttempts({}, 'repair', 'contract', 'base');
          if (expected > builds) {
            attempt.begin(String(++builds), 'direct', { provider: 'fixture', model: 'builder' });
            attempt.fail(new EngineFailure('review-rejected', 'candidate rejected'));
          }
          throw attempt.dispatchFailure(new EngineFailure(cause, 'repair unavailable'));
        },
        retryAt(category) { assert.equal(category, cause); return 123456; },
        reportFailure(_id, error) { assert.equal((error as EngineFailure).category, cause); },
      }, undefined, {
        readFailures: () => saved, readState: () => undefined,
        writeState(file, value) { assert.equal(file, 'failures.json'); saved = JSON.stringify(value); },
      });
      assert.equal(parseFailures(saved).repair?.count ?? 0, expected);
      if (expected) assert.equal(parseFailures(saved).repair.reason, 'candidate rejected');
      assert.equal(result.wakeAt, expected === 2 ? undefined : 123456);
    }
    assert.equal(builds, 2);
    assert.equal(dispatches, 4);
  }
  // Reconstruct a new owner from exactly the durable bytes visible inside
  // repair, before the old dispatch has returned or run its catch block.
  {
    let saved: string | null = null, interrupted: string | null = null, builds = 0;
    const landed = new Set<string>();
    const pass = (recover: boolean) => runLoop([goal('repair')], {
      readLanded: () => landed,
      runGoal(id, _goal, _guidance, _final, _once, onCounted) {
        builds++;
        const attempt = goalAttempts({}, id, 'contract', 'base', onCounted);
        attempt.begin('first', 'direct', { provider:'fixture', model:'builder' });
        attempt.fail(new EngineFailure('review-rejected', 'reject'));
        interrupted = saved;
        attempt.begin('second', 'diagnose', { provider:'fixture', model:'builder' });
        if (recover) { landed.add(id); attempt.succeed('tip'); return; }
        const error = new EngineFailure('check-failed', 'repair rejected');
        attempt.fail(error);
        throw error;
      }, reportFailure() {},
    }, undefined, {
      readFailures: () => saved, readState: () => undefined,
      writeState(file, value) { assert.equal(file, 'failures.json'); saved = JSON.stringify(value); },
    });
    await pass(true);
    assert.equal(parseFailures(saved).repair, undefined);
    landed.clear();
    saved = interrupted;
    assert.equal(parseFailures(saved).repair.count, 1);
    await pass(false);
    assert.equal(parseFailures(saved).repair.count, 2);
    saved = interrupted;
    await pass(false);
    assert.equal(builds, 2);
    const dir = mkdtempSync(join(tmpdir(), 'maxxing-restart-'));
    try {
      const events = openEngineEvents(dir);
      const files = repositoryLoopState(dir);
      files.writeState('failures.json', parseFailures(saved));
      const history = openFailureHistory(dir, events);
      for (let i = 0; i < 2; i++) {
        await runLoop([goal('repair')], {
          readLanded: () => new Set(), runGoal() { assert.fail('unexpected dispatch'); }, reportFailure() {},
        }, undefined, files, { events, history });
      }
      assert.equal(readEvents(dir, { kind:'goal.escalated' }).length, 1);
      assert.equal(requestGoalRetry(dir, 'repair', undefined, { once:true }).resetBudget, false);
    } finally { rmSync(dir, { recursive:true, force:true }); }
  }
  // A terminal candidate rejection precedes landing. Re-pinning a large
  // target only to return idle can hold shared admission long after escalation.
  for (const rejection of [new CommandStalledError('timeout'), new NativeInferenceError('copilot hung', 'hung'),
    new NativeInferenceError('provider unavailable', 'provider-outage'), new EngineFailure('check-failed', 'format'),
    new EngineFailure('review-rejected', 'rejected')]) {
    for (const scenario of ['terminal', 'sibling', 'retry', 'uncertain', 'blocked', 'dismissed', 'exhausted', 'pause'] as const) {
      const work = [goal('done'), goal('stalled')];
      if (scenario === 'blocked') work.push(goal('child', 'stalled'));
      if (scenario === 'sibling' || scenario === 'dismissed' || scenario === 'exhausted') work.push(goal('other'));
      const dismissed = new Set(scenario === 'dismissed' ? ['other'] : []);
      const saved = scenario === 'exhausted' ? JSON.stringify({ other: { count: 1, reason: 'spent' } }) : null;
      const completed = new Set(['done']);
      const attempts: string[] = [];
      let scans = 0;
      const retries = new Set<string>();
      const result = await runLoop(work, {
        readLanded() { scans++; return new Set(completed); },
        runGoal(id) {
          attempts.push(id);
          if (attempts.length === 1) {
            if (scenario === 'retry') retries.add(id);
            if (scenario === 'uncertain') throw new Error('checks rejected after uncertain ref update');
            throw rejection;
          }
          completed.add(id);
        },
        reportFailure() {},
      }, undefined, { readFailures: () => saved, readState: () => undefined, writeState() {} }, undefined, {
        boundary: () => ({ stop: scenario === 'pause' && attempts.length ? 'paused' : undefined, retries, dismissed }),
        retry(id) { retries.delete(id); return undefined; }, async approve() { assert.fail('unexpected approval'); },
      }, () => 1);
      assert.equal(result.status, scenario === 'retry' ? 0 : 1);
      assert.deepEqual(attempts, scenario === 'retry' ? ['stalled', 'stalled'] :
        scenario === 'sibling' ? ['stalled', 'other'] : ['stalled']);
      if (scenario === 'pause') assert.equal(result.line, 'wait paused resume');
      const rescan = scenario === 'sibling' || scenario === 'retry' || scenario === 'uncertain';
      assert.equal(scans, rescan ? attempts.length + 1 : 1, scenario);
    }
  }

  // A terminal failure on the second goal must preserve the first goal's wake.
  for (const watch of [false, true]) {
    const result = await runLoop([goal('deferred'), goal('terminal')], {
      readLanded: () => new Set(),
      runGoal(id) {
        if (id === 'deferred') throw watch ? new EngineFailure('network', 'offline') : new BudgetExhausted(123456);
        throw new EngineFailure('check-failed', 'format');
      },
      retryAt: watch ? () => 123456 : undefined,
      reportFailure() {},
    }, undefined, undefined, undefined, undefined, () => 1);
    assert.equal(result.wakeAt, 123456);
  }

  const retryDir = mkdtempSync(join(tmpdir(), 'maxxing-single-retry-'));
  try {
    const files = repositoryLoopState(retryDir);
    const gate = openOperatorGate(retryDir, openEngineEvents(retryDir));
    const retry = () => requestGoalRetry(retryDir, 'invalid', 'fresh review', { once: true });
    assert.throws(retry);
    files.writeState('failures.json', { invalid: { count: 2, reason: 'invalid' } });
    mkdirSync(join(retryDir, 'escalations'), { recursive: true, mode: 0o700 });
    writeFileSync(join(retryDir, 'escalations/invalid.json'), JSON.stringify({ goalId: 'invalid', category: 'review-invalid' }), { mode: 0o600 });
    assert.equal(retry().resetBudget, false);
    assert.throws(retry);
    // Withdraw the request after the scheduler sees it but before the claim.
    let claims = 0;
    await runLoop([goal('invalid')], {
      readLanded: () => new Set(),
      runGoal() { assert.fail('dispatched without a retry'); },
      reportFailure() { assert.fail('unexpected failure'); },
    }, undefined, files, undefined, {
      ...gate,
      retry(id) {
        claims++;
        rmSync(join(retryDir, 'retry-requests', id + '.json'));
        return gate.retry(id);
      },
    });
    assert.equal(claims, 1);
    assert.equal(parseFailures(files.readFailures()).invalid.count, 2);
    assert.equal(retry().resetBudget, false);
    let calls = 0;
    for (let pass = 0; pass < 2; pass++) {
      await runLoop([goal('invalid')], {
        readLanded: () => new Set(),
        runGoal(_id, _goal, guidance, final, once) {
          assert.equal(once, true);
          assert.equal(guidance, 'fresh review');
          assert.equal(final, true);
          calls++;
          throw new Error('Review rejected');
        },
        reportFailure(_id, error) { assert.match(String(error), /Review rejected/); },
      }, undefined, files, undefined, gate);
    }
    assert.equal(calls, 1);
    assert.equal(parseFailures(files.readFailures()).invalid.count, 3);
    assert.equal(retry().resetBudget, false);
    assert.equal(gate.retry('invalid')?.once, true);
    assert.equal(gate.retry('invalid'), undefined);
    assert.equal(retry().resetBudget, false); // a crash did not consume the incident
  } finally { rmSync(retryDir, { recursive: true, force: true }); }

  const state = mkdtempSync(join(tmpdir(), 'maxxing-planner-evidence-'));
  try {
    const events = openEngineEvents(state);
    const history = openFailureHistory(state, events);
    const hash = 'a'.repeat(64);
    const attempt = 'b'.repeat(32);
    const folder = join(state, 'evidence', attempt);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, 'builder-reply.txt'), '<invoke name="grep">private content</invoke>', { mode: 0o600 });
    history.record('broken', hash, { attempt, outcome: 'failed', category: 'patch-failed', strategy: 'direct', timestamp: new Date().toISOString() });
    const checked = 'c'.repeat(32);
    const gate = join(state, 'evidence', checked);
    mkdirSync(gate, { mode: 0o700 });
    writeFileSync(join(gate, 'gate.json'), JSON.stringify({ results: [{ passed: false, exitCode: 1, termination: 'exit',
      stdout: Buffer.from('progress '.repeat(200) + 'missing export').toString('base64'),
      stderr: Buffer.from('token=private-key').toString('base64') }] }), { mode: 0o600 });
    history.record('broken', hash, { attempt: checked, outcome: 'failed', category: 'check-failed', strategy: 'diagnose', timestamp: new Date().toISOString() });
    const record = new Map<string, unknown>();
    let calls = 0;
    for (let i = 0; i < 4; i++) {
      const pass = runLoop([goal('broken')], {
        readLanded: () => new Set(),
        runGoal() { assert.fail('Should not dispatch a blocked proposal'); },
        reportFailure(_id, error) { throw error; },
      }, {
        objective: 'Repair the blockage', reviewer: { provider: 'copilot', model: 'fixture-reviewer', effort: 'low' },
        manifestGoals: [], target: { scope: () => true, checks: [['true']], workspace: true },
        readTip: () => 'a'.repeat(40), readObjective: () => 'Repair the blockage',
        readTree: () => ({ paths: ['file'], sizes: new Map([['file', 42]]) }),
        evidence: () => history.evidence(hash),
        async infer() { return assert.fail('Workspace plan used patch inference'); },
        async planInWorkspace(tip, prompt) {
          assert.equal(tip, 'a'.repeat(40));
          assert.doesNotMatch(prompt, /private content|private-key/);
          const [{ evidence }] = JSON.parse(prompt).friction;
          assert.equal(evidence[0].stage, 'builder reply rejected before checks');
          assert.deepEqual(evidence[0].tools, ['grep']);
          assert.match(evidence[1].gate.stdout, /missing export$/);
          assert.equal(evidence[1].gate.stderr, '[redacted]');
          return JSON.stringify({ goals: [{ id: `blocked-${++calls}`, dependsOn: ['broken'], title: 'Blocked',
            whyNow: 'Fixture', acceptance: 'Pass', nonGoals: [], editableFiles: ['file'], contextFiles: [], checks: [] }] });
        },
        now: () => i * 600_000, readFailures: () => '{"broken":{"count":2,"reason":"token=private-key"}}',
        readState: file => record.get(file), writeState: (file, value) => { record.set(file, value); },
      }, undefined, { events, history });
      if (i < 3) await assert.rejects(pass, /Invalid planner reply/);
      else await pass;
    }
    assert.equal(calls, 3);
    assert.equal(readEvents(state, { kind: 'plan.finished' }).length, 3);
    assert.equal(readEvents(state, { kind: 'plan.skipped' })[0]?.category, 'empty-pass-limit');
    assert.equal(record.has('admitted.json'), false);
    assert.equal(record.has('proposals.json'), false);

    const landed = new Set(['done']);
    const dispatches: string[] = [];
    const proposal = (id: string, dependency: string) => ({ id, dependsOn: [dependency], title: id,
      whyNow: 'Fixture', acceptance: 'Pass', nonGoals: [], editableFiles: ['file'], contextFiles: [], checks: [] });
    record.clear();
    const plan = (blocked: boolean) => runLoop([goal('done'), goal('dismissed'), goal('waiting', 'dismissed')], {
      readLanded: () => landed,
      runGoal(id) { dispatches.push(id); landed.add(id); },
      reportFailure(_id, error) { throw error; },
    }, {
      objective: 'Dispatch independent work', reviewer: { provider: 'copilot', model: 'fixture-reviewer', effort: 'low' },
      manifestGoals: [], target: { scope: () => true, checks: [['true']], workspace: true },
      readTip: () => 'b'.repeat(40), readObjective: () => 'Dispatch independent work',
      readTree: () => ({ paths: ['file'], sizes: new Map([['file', 42]]) }),
      async infer(_route, prompt) {
        const { recentLandings, existingIds } = JSON.parse(prompt);
        assert.deepEqual(recentLandings, ['done']);
        assert.ok(existingIds.includes('dismissed'));
        return JSON.stringify({ goals: blocked
          ? [proposal('duplicate', 'dismissed'), proposal('indirect', 'waiting')]
          : [proposal('first', 'done'), proposal('next', 'first')] });
      },
      now: () => blocked ? 0 : 600_000, readFailures: () => null, readState: file => record.get(file),
      writeState: (file, value) => { record.set(file, value); },
    }, undefined, undefined, {
      boundary: () => ({ stop: undefined, dismissed: new Set(['dismissed']), retries: new Set<string>() }),
      retry: () => undefined, async approve() { assert.fail('Unexpected approval'); },
    });
    await assert.rejects(plan(true), /Invalid planner reply/);
    assert.equal(record.has('admitted.json'), false);
    assert.deepEqual(dispatches, []);
    await plan(false);
    assert.deepEqual(dispatches, ['first', 'next']);

    const parkedRun = async (mode: 'watch' | 'ordinary' | 'direct' | 'finite', exhausted = false) => {
      const landedNow = new Set<string>();
      const ran: string[] = [];
      const memory = new Map<string, unknown>();
      if (exhausted) {
        memory.set('planner.json', { ambitionHash: createHash('sha256').update('Find unrelated work').digest('hex'),
          landingTip: '9'.repeat(40), finishedAt: 0, emptyPasses: 3 });
      }
      let asked = 0;
      const parkedFailures = JSON.stringify(Object.fromEntries(['p1', 'p2', 'p3'].map(id => [id, { count: 2, reason: 'parked' }])));
      const run = (signal?: AbortSignal) => runLoop([goal('p1'), goal('p2'), goal('p3'), goal('dependent', 'p1')], {
        readLanded: () => landedNow,
        runGoal(id) { ran.push(id); landedNow.add(id); },
        reportFailure(_id, error) { throw error; },
      }, {
        objective: 'Find unrelated work', reviewer: { provider: 'copilot', model: 'fixture-reviewer', effort: 'low' },
        manifestGoals: [], target: { scope: () => true, checks: [['true']], workspace: true },
        ...(mode === 'direct' && { continuous: true }), watching: isActiveWatch(signal),
        readTip: () => '9'.repeat(40), readObjective: () => 'Find unrelated work',
        readTree: () => ({ paths: ['file'], sizes: new Map([['file', 42]]) }),
        async infer() {
          asked++;
          return JSON.stringify({ goals: [proposal('independent', 'done')].map(item => ({ ...item, dependsOn: [] })) });
        },
        now: () => 1_000_000, readFailures: () => parkedFailures,
        readState: file => memory.get(file), writeState: (file, value) => { memory.set(file, value); },
      });
      if (mode === 'watch') {
        let result: Awaited<ReturnType<typeof run>> | undefined;
        await watchRepository(async signal => {
          result = await run(signal);
          process.emit('SIGINT');
          return 0;
        }, state);
        assert.ok(result);
      } else {
        await run(mode === 'ordinary' ? new AbortController().signal : undefined);
      }
      return { ran, asked, admitted: memory.has('admitted.json') };
    };
    assert.deepEqual(await parkedRun('watch'), { ran: ['independent'], asked: 1, admitted: true });
    assert.deepEqual(await parkedRun('direct'), { ran: ['independent'], asked: 1, admitted: true });
    assert.deepEqual(await parkedRun('ordinary'), { ran: [], asked: 0, admitted: false });
    assert.deepEqual(await parkedRun('finite'), { ran: [], asked: 0, admitted: false });
    assert.deepEqual(await parkedRun('watch', true), { ran: [], asked: 0, admitted: false });
    assert.deepEqual(await parkedRun('direct', true), { ran: [], asked: 0, admitted: false });

    const files = repositoryLoopState(state);
    const operator = openOperatorGate(state, openEngineEvents(state));
    const attempts: Array<string | undefined> = [];
    await runLoop([goal('retry-during-scan')], {
      readLanded() {
        if (attempts.length === 1) requestGoalRetry(state, 'retry-during-scan', 'Use the corrected input');
        return new Set();
      },
      runGoal(_id, _contract, guidance) {
        attempts.push(guidance);
        if (attempts.length > 2) assert.fail('Retry request was reused');
        throw new Error('Candidate rejected');
      },
      reportFailure(_id, error) { assert.match(String(error), /Candidate rejected/); },
    }, undefined, files, undefined, operator, () => 1);
    assert.deepEqual(attempts, [undefined, 'Use the corrected input']);
    assert.equal(operator.boundary().retries.size, 0);
    assert.equal(parseFailures(files.readFailures())['retry-during-scan'].count, 1);

    const ready = [goal('core'), goal('independent')];
    const completed = new Set<string>();
    const work: string[] = [];
    const runTarget = () => runLoop(ready, {
      readLanded: () => completed,
      runGoal(id) {
        work.push(id);
        if (work.length === 1) throw new Error('Candidate rejected');
        completed.add(id);
      },
      reportFailure(_id, error) { assert.match(String(error), /Candidate rejected/); },
    }, {
      ...files, objective: 'Finish the queue', reviewer: { provider: 'copilot', model: 'fixture-reviewer', effort: 'low' },
      manifestGoals: [], target: { scope: () => true, checks: [['true']], workspace: true },
      readTip: () => 'c'.repeat(40), readObjective: () => 'Finish the queue', readTree: () => [],
      async infer() {
        work.push('plan');
        return '{"goals":[],"reason":"complete"}';
      },
      now: () => 0,
    }, undefined, { events, history });
    assert.equal((await runTarget()).status, 1);
    assert.deepEqual(work, ['core', 'independent']);
    assert.equal(files.readState('planner.json'), undefined);
    assert.equal(readEvents(state, { kind: 'plan.skipped' }).at(-1)?.category, 'retry-pending');
    assert.equal((await runTarget()).status, 0);
    assert.deepEqual(work, ['core', 'independent', 'core', 'plan']);

    const recovered = mkdtempSync(join(tmpdir(), 'maxxing-invalid-recovery-'));
    try {
      const recoveredEvents = openEngineEvents(recovered);
      const recoveredFiles = repositoryLoopState(recovered);
      let replies = 0;
      const invalidPlan = (continuous: boolean, now: number) => runLoop([], {
        readLanded: () => new Set(), runGoal: () => assert.fail('Unexpected dispatch'), reportFailure: () => assert.fail('Not a goal'),
      }, {
        ...recoveredFiles, objective: 'Plan work', manifestGoals: [], continuous,
        reviewer: { provider: 'copilot', model: 'fixture', effort: 'low' },
        target: { scope: () => true, checks: [['true']], workspace: true },
        readTip: () => 'e'.repeat(40), readObjective: () => 'Plan work', now: () => now, readTree: () => [],
        async infer() { replies++; return 'private reply'; },
      }, undefined, { events: recoveredEvents, history: openFailureHistory(recovered, recoveredEvents) });
      await assert.rejects(invalidPlan(false, 0), /Invalid planner reply/);
      assert.equal(replies, 1);
      const rejected = await invalidPlan(true, 600_000);
      assert.equal(rejected.status, 0);
      assert.equal(replies, 2);
      const finished = readEvents(recovered, { kind: 'plan.finished' }).at(-1);
      assert.equal(finished?.outcome, 'rejected');
      assert.equal(finished?.category, 'invalid-reply');
      assert.equal((recoveredFiles.readState('planner.json') as { emptyPasses: number }).emptyPasses, 2);
      await assert.rejects(invalidPlan(true, 1_200_000), /Invalid planner reply/);

      const pending = new Set<string>();
      const reviewed = await runLoop([goal('reviewed')], {
        readLanded: () => pending,
        runGoal() { throw new Error('Invalid independent verdict'); },
        reportFailure() {},
      }, {
        ...recoveredFiles, objective: 'Finish', manifestGoals: [], continuous: true,
        reviewer: { provider: 'copilot', model: 'fixture', effort: 'low' },
        target: { scope: () => true, checks: [['true']], workspace: true },
        readTip: () => 'f'.repeat(40), readObjective: () => 'Finish', readTree: () => [],
        async infer() { return assert.fail('Retry must not plan'); }, now: () => 0,
      }, undefined, { events: recoveredEvents, history: openFailureHistory(recovered, recoveredEvents) });
      assert.deepEqual(reviewed, { line: 'plan skipped: retry-pending', status: 1 });
      const skipped = readEvents(recovered, { kind: 'plan.skipped' }).at(-1);
      assert.equal(skipped?.goalId, 'reviewed');
      assert.equal(skipped?.category, 'retry-pending');
      assert.match(String(skipped?.summary), /review-invalid/);
    } finally {
      rmSync(recovered, { recursive: true });
    }

    const failPlan = (prepare: boolean) => runLoop([], {
      readLanded: () => new Set(), runGoal: () => assert.fail('Unexpected dispatch'), reportFailure: () => assert.fail('Not a goal'),
    }, {
      ...files, objective: 'Plan work', manifestGoals: [], reviewer: { provider: 'copilot', model: 'fixture', effort: 'low' },
      readTip: () => 'd'.repeat(40), readObjective: () => 'Plan work', now: () => 600_001,
      readTree() { if (prepare) throw new Error('Tree unavailable'); return []; },
      async infer() { throw new Error('Provider unavailable'); },
    }, undefined, { events, history });
    const prior = readEvents(state, { kind: 'attempt.started' }).length;
    await assert.rejects(failPlan(true), /Tree unavailable/);
    assert.equal(readEvents(state, { kind: 'attempt.started' }).length, prior);
    assert.equal(readEvents(state, { kind: 'plan.failed' }).length, 1);
    await assert.rejects(failPlan(false), /Provider unavailable/);
    const failed = readEvents(state, { kind: 'plan.finished' }).at(-1);
    assert.ok(failed?.attemptId && failed.outcome === 'failed');
    assert.equal(failed.attemptId, readEvents(state, { kind: 'attempt.started' }).at(-1)?.attemptId);
  } finally {
    rmSync(state, { recursive: true });
  }
  const absent = Object.freeze(parseFailures(null));
  assert.deepEqual(absent, {});
  const once = Object.freeze(recordFailure(absent, '__proto__', 'original', false));
  const short = 'x'.repeat(999);
  assert.deepEqual(recordFailure(once, '__proto__', '\u{1f600}' + short, true),
    { ['__proto__']: { count: 1, reason: '\u{1f600}' + 'x'.repeat(252) + '[truncated]' + 'x'.repeat(733) } });
  const diagnostic = recordFailure({}, 'checks',
    'Deterministic checks failed: stdout=' + 'x'.repeat(4000) + '; stderr=missing required export', false).checks.reason;
  assert.ok(diagnostic.startsWith('Deterministic checks failed: stdout='));
  assert.ok(diagnostic.endsWith('; stderr=missing required export'));
  assert.ok(Buffer.byteLength(diagnostic) <= 1000);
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
  const boundedReason = 'prefix\u{1f600}' + '\u00e9'.repeat(123) + '[truncated]' + '\u00e9'.repeat(364) + '\u{1f600}';
  const second = { retry: { count: 2, reason: boundedReason }, miss: { count: 2, reason: missing } };
  const withoutRetry = { miss: second.miss };
  const missFriction = { id: 'miss', reason: missing };
  const both = [{ id: 'retry', reason: boundedReason }, missFriction];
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

  const escalations = [goal('esc-1'), goal('esc-2'), goal('esc-3')];
  const escalationFiles = new Map<string, string>([
    ['failures.json', JSON.stringify({
      'esc-1': { count: 2, reason: 'failed one' },
      'esc-2': { count: 2, reason: 'failed two' },
      'esc-3': { count: 2, reason: 'failed three' },
    })],
  ]);
  assert.deepEqual(await runLoop(escalations, {
    readLanded: () => new Set(),
    runGoal() { assert.fail('Dispatched parked escalated goal'); },
    reportFailure() { assert.fail('Reported failure without dispatch'); },
  }, {
    objective: 'Refresh the guide',
    reviewer: { provider: 'copilot', model: 'fixture-reviewer', effort: 'medium' },
    manifestGoals: [],
    readTip: () => '9'.repeat(40),
    readTree() { assert.fail('Read tree despite pending escalations cap'); },
    readObjective: () => 'Refresh the guide',
    async infer() { assert.fail('Invoked planner despite pending escalations cap'); },
    now: () => 10_000,
    readFailures: () => escalationFiles.get('failures.json') ?? null,
    readState(file) {
      const raw = escalationFiles.get(file);
      return raw === undefined ? undefined : JSON.parse(raw);
    },
    writeState() { assert.fail('Wrote planner state despite pending escalations cap'); },
  }), { line: 'plan skipped: escalations-pending', status: 1 });

  // A retry request unparks its goal, so it no longer counts toward the cap.
  let retriedPlans = 0;
  assert.deepEqual(await runLoop([goal('esc-1', 'esc-2'), goal('esc-2'), goal('esc-3')], {
    readLanded: () => new Set(),
    runGoal() { assert.fail('Dispatched parked or blocked goal'); },
    reportFailure() { assert.fail('Reported failure without dispatch'); },
  }, {
    objective: 'Refresh the guide',
    reviewer: { provider: 'copilot', model: 'fixture-reviewer', effort: 'medium' },
    manifestGoals: [],
    readTip: () => '9'.repeat(40),
    readTree: () => ({ paths: ['file'], sizes: new Map([['file', 42]]) }),
    readObjective: () => 'Refresh the guide',
    async infer(_route, prompt) {
      retriedPlans++;
      assert.deepEqual(JSON.parse(prompt).friction, [
        { id: 'esc-2', reason: 'failed two' }, { id: 'esc-3', reason: 'failed three' },
      ]);
      return '{"goals":[],"reason":"fixture"}';
    },
    now: () => 10_000,
    readFailures: () => escalationFiles.get('failures.json') ?? null,
    readState(file) {
      const raw = escalationFiles.get(file);
      return raw === undefined ? undefined : JSON.parse(raw);
    },
    writeState() {},
  }, undefined, undefined, {
    boundary: () => ({ stop: undefined, dismissed: new Set<string>(), retries: new Set(['esc-1']) }),
    retry: () => undefined, async approve() { assert.fail('Unexpected approval'); },
  }), { line: 'planned none: fixture', status: 1 });
  assert.equal(retriedPlans, 1);

  const unavailable = new NativeInferenceError('fixture provider unavailable');
  const resumed = new Set<string>();
  const providerIO = {
    readFailures: () => null,
    readState: () => undefined,
    writeState() { assert.fail('A provider failure must not charge the goal'); },
  };
  for (const firstRun of [true, false]) {
    const result = await runLoop([goal('provider'), goal('unrelated')], {
      readLanded: () => resumed,
      runGoal(id) {
        if (firstRun && id === 'provider') throw unavailable;
        resumed.add(id);
      },
      reportFailure(id, error) {
        assert.equal(id, 'provider');
        assert.equal(error, unavailable);
      },
      retryAt: () => 123456,
    }, undefined, providerIO);
    if (firstRun) {
      assert.equal(result.wakeAt, 123456);
      assert.equal(result.line, 'plan skipped: retry-pending');
    }
    assert.equal(result.status, firstRun ? 1 : 0);
    assert.equal(resumed.has('unrelated'), true);
    assert.equal(resumed.has('provider'), !firstRun);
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
  await validateHandoffs();
  await validateDivergentDeliveryFixture();
}

async function validateHandoffs(): Promise<void> {
  const contractHash = 'd'.repeat(64);
  const tip = 'e'.repeat(40);
  const checks = [['./verify']];
  const rules = [{ goal: 'first', contractHash, checks }];
  const landing = { goal: 'first', contractHash, tip };
  const run = (store: Map<string, unknown>, extra: Partial<Parameters<typeof runLandingHandoff>[0]> = {}, calls: string[] = []) =>
    runLandingHandoff({
      rules, landing, current: async () => true, read: async key => store.get(key),
      write: async (key, value) => { calls.push('write'); store.set(key, JSON.parse(JSON.stringify(value))); },
      validate: async () => { calls.push('validate'); return true; }, ...extra,
    });
  assert.equal(await run(new Map(), { landing: { ...landing, goal: 'other' } }), 'skip');
  assert.equal(await run(new Map(), { landing: { ...landing, contractHash: 'f'.repeat(64) } }), 'blocked');
  const store = new Map<string, unknown>();
  const calls: string[] = [];
  assert.equal(await run(store, {}, calls), 'passed');
  assert.deepEqual(calls, ['validate', 'write']);
  assert.doesNotMatch(JSON.stringify([...store]), /verify/);
  assert.equal(await run(store, { validate: () => assert.fail('Replay reran validation') }), 'passed');
  const [[key, receipt]] = [...store] as [[string, Record<string, unknown>]];
  for (const bad of [{ ...receipt, tip: 'a'.repeat(40) }, { ...receipt, outcome: 'started' }, { ...receipt, extra: 1 }, null, 'x']) {
    const repaired = new Map<string, unknown>([[key, bad]]);
    const repairCalls: string[] = [];
    assert.equal(await run(repaired, {}, repairCalls), 'passed');
    assert.deepEqual(repairCalls, ['validate', 'write']);
    assert.deepEqual(repaired.get(key), receipt);
    assert.equal(await run(repaired, { validate: () => assert.fail('Replay reran validation') }), 'passed');
    assert.equal(await run(new Map([[key, bad]]), { validate: () => false }), 'failed');
    assert.equal(await run(new Map([[key, bad]]), { current: () => false, validate: () => assert.fail('Ran while held') }), 'blocked');
  }
  const failed = new Map<string, unknown>();
  assert.equal(await run(failed, { validate: () => false }), 'failed');
  assert.equal(await run(failed, { validate: () => assert.fail('Replay reran validation') }), 'failed');
  let reads = 0;
  const stale = new Map<string, unknown>();
  assert.equal(await run(stale, { current: () => ++reads < 2 }), 'blocked');
  assert.equal(stale.size, 0);
  assert.equal(await run(stale, { current: () => false, validate: () => assert.fail('Ran while held') }), 'blocked');
  const interrupted = new Map<string, unknown>();
  await assert.rejects(run(interrupted, { validate() { throw new Error('interrupted'); } }), /interrupted/);
  assert.equal(interrupted.size, 0);

  // Ordering: the dependent is dispatched only after verification, including after restart.
  const attempt = async (validate: () => boolean, receipts: Map<string, unknown>, landed: Set<string>, dispatched: string[]) => {
    const order: string[] = [];
    await runLoop([goal('first'), goal('second', 'first')], {
      async readLanded() {
        if (landed.has('first') && await run(receipts, { validate: () => { order.push('validate'); return validate(); } }) !== 'passed') {
          throw new Error('handoff stopped');
        }
        return new Set(landed);
      },
      runGoal(id) { order.push(`run:${id}`); dispatched.push(id); landed.add(id); },
      reportFailure(_id, error) { throw error; },
    });
    return order;
  };
  const receipts = new Map<string, unknown>();
  const landed = new Set<string>();
  const dispatched: string[] = [];
  assert.deepEqual(await attempt(() => true, receipts, landed, dispatched), ['run:first', 'validate', 'run:second']);
  assert.deepEqual(dispatched, ['first', 'second']);
  assert.deepEqual(await attempt(() => assert.fail('Restart reran validation'), receipts, landed, []), []);
  const bad = new Map<string, unknown>();
  const gated: string[] = [];
  await assert.rejects(attempt(() => false, bad, new Set(), gated), /handoff stopped/);
  assert.deepEqual(gated, ['first']);

  // A stopped handoff keeps a landed goal visible as needing a decision, and a passing verification clears it.
  const dir = mkdtempSync(join(tmpdir(), 'maxxing-handoff-status-'));
  try {
    mkdirSync(join(dir, 'escalations'));
    writeFileSync(join(dir, 'escalations', 'first.json'), '{}');
    const failureRow = { count: 1, reason: 'Landing first failed project verification; fix main and restart to continue' };
    writeFileSync(join(dir, 'failures.json'), JSON.stringify({ first: failureRow }));
    const entry = { id: 'first', title: 'First', priority: 1, dependsOn: [], contractHashes: [contractHash], approval: 'auto', source: 'fixture' } as const;
    const dependent = { ...entry, id: 'second', dependsOn: ['first'] };
    const landing = { commit: tip, time: 1, subject: 'Land', goalId: 'first', contractHash, files: [] };
    const status = () => buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [entry, dependent], invalid: [] },
      landings: { landings: [landing], rolledBack: [], truncated: false }, isAlive: () => true });
    const held = status();
    assert.equal(held.goalStates.first, 'escalated');
    assert.equal(held.needsYou.find(item => item.kind === 'escalated')?.goalId, 'first');
    assert.equal(held.goalStates.second, 'ready', 'landing credit for dependents is unchanged');
    writeFileSync(join(dir, 'failures.json'), '{}');
    assert.equal(status().goalStates.first, 'landed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function validateDivergentDeliveryFixture(): Promise<void> {
  const { mergeDeliveryEdit, verifyDivergentDelivery } = await import('./native_delivery.ts');
  const b = (text: string) => Buffer.from(text);
  const [o, r, c, m] = [b('a\n'), b('b\n'), b('c\n'), b('d\n')];
  let calls = 0;
  const merge = (out: Buffer | undefined) => () => { calls++; return out; };
  assert.deepEqual(mergeDeliveryEdit(o, r, c, merge(m)), m);
  assert.equal(calls, 1);
  const bad = [Buffer.alloc(0), Buffer.alloc(65537, 97), Buffer.from([0xff]), b('a\0'), b('x\n<<<<<<< ours\n'), b('=======\n')];
  for (const input of bad) {
    calls = 0;
    assert.equal(mergeDeliveryEdit(input, r, c, merge(m)), undefined);
    assert.equal(mergeDeliveryEdit(o, input, c, merge(m)), undefined);
    assert.equal(mergeDeliveryEdit(o, r, input, merge(m)), undefined);
    assert.equal(calls, 0);
    assert.equal(mergeDeliveryEdit(o, r, c, merge(input)), undefined);
  }
  for (const pair of [[o, o, c], [o, r, o], [o, r, r]] as const) {
    calls = 0;
    assert.equal(mergeDeliveryEdit(pair[0], pair[1], pair[2], merge(m)), undefined);
    assert.equal(calls, 0);
  }
  for (const same of [o, r, c, undefined]) assert.equal(mergeDeliveryEdit(o, r, c, merge(same)), undefined);
  assert.throws(() => mergeDeliveryEdit(o, r, c, () => { throw new Error('merge'); }), /merge/);

  const binding = 'a'.repeat(64);
  const good = { binding, accept: true, reason: 'ok' };
  const run = async (name: string, over: { verify?: unknown; current?: unknown[]; verdict?: unknown } = {}) => {
    const seen: string[] = [];
    const currents = over.current ?? [true, true];
    const result = await verifyDivergentDelivery(name, {
      verify: () => { seen.push('verify'); return 'verify' in over ? over.verify : true; },
      current: () => { seen.push('current'); return currents[seen.filter(s => s === 'current').length - 1]; },
      review: () => { seen.push('review'); return 'verdict' in over ? over.verdict : good; },
    });
    return { result, seen };
  };
  assert.deepEqual(await run(binding), { result: 'approved', seen: ['verify', 'current', 'review', 'current'] });
  for (const name of ['', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)]) {
    assert.deepEqual(await run(name), { result: 'review', seen: [] });
  }
  assert.deepEqual(await run(binding, { verify: 1 }), { result: 'checks', seen: ['verify'] });
  assert.deepEqual(await run(binding, { current: [false] }), { result: 'stale', seen: ['verify', 'current'] });
  assert.deepEqual(await run(binding, { current: [true, false] }), { result: 'stale', seen: ['verify', 'current', 'review', 'current'] });
  const denied = [Object.create(good), Object.defineProperty({ ...good }, 'hidden', { value: true }),
    { ...good, [Symbol('hidden')]: true }, undefined, null, 'ok', [], { ...good, binding: 'b'.repeat(64) }, { ...good, accept: 'true' },
    { ...good, accept: false }, { ...good, reason: '  ' }, { ...good, reason: 1 }, { ...good, extra: 1 },
    { binding, accept: true }, { binding, accept: true, other: 'x' }];
  for (const verdict of denied) {
    assert.deepEqual(await run(binding, { verdict }), { result: 'review', seen: ['verify', 'current', 'review'] });
  }
  await assert.rejects(verifyDivergentDelivery(binding, {
    verify: () => { throw new Error('boom'); }, current: () => true, review: () => good,
  }), /boom/);
}
