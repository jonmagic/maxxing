import assert from 'node:assert/strict';
import { NativeInferenceError } from './native_inference.ts';
import { parseFailures, recordFailure, runLoop } from './native_loop.ts';

const goal = (id: string, ...dependsOn: string[]) => ({ id, dependsOn });

export async function validateLoopFailuresFixture(): Promise<void> {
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
    }, undefined, providerIO);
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
}
