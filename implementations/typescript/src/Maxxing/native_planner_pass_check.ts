import { strict as assert } from 'node:assert';
import type { ProposedGoal } from './native_planner.ts';
import { passAllowed, recordPass, settlePass } from './native_planner_pass.ts';
import type { PassDecision, PassOutcome, PassRecord, PassSettings, PassView } from './native_planner_pass.ts';

export function validatePlannerPassFixture(): void {
  const snapshots = new Map<object, unknown>();
  function freeze<T extends object>(value: T): T {
    snapshots.set(value, structuredClone(value));
    Object.freeze(value);
    return value;
  }

  const before = freeze({ ambitionHash: 'ambition', landingTip: 'tip' });
  const same = freeze({ ...before });
  const changedAmbition = freeze({ ...before, ambitionHash: 'next-ambition' });
  const changedTip = freeze({ ...before, landingTip: 'next-tip' });
  const changes = [changedAmbition, changedTip];
  const last = freeze({ ...before, finishedAt: 100, emptyPasses: 1 });
  const capped = freeze({ ...last, emptyPasses: 2 });
  const above = freeze({ ...last, emptyPasses: 3 });
  const settings = freeze({ cooldownMs: 10, emptyPassLimit: 2 });
  const zeroCooldown = freeze({ ...settings, cooldownMs: 0 });
  const allowed = { allowed: true } as const;
  const limited = { allowed: false, reason: 'empty-pass-limit' } as const;
  const cooldown = { allowed: false, reason: 'cooldown', wakeAt: 110 } as const;
  const max = Number.MAX_SAFE_INTEGER;
  const decisions: readonly [PassRecord | null, PassView, number, PassSettings, PassDecision][] = [
    [null, same, 0, settings, allowed],
    [last, same, 109, settings, cooldown],
    [last, same, 110, settings, allowed],
    [last, same, 100, zeroCooldown, allowed],
    [last, same, 99, zeroCooldown, { ...cooldown, wakeAt: 100 }],
    [capped, same, 110, settings, limited],
    [above, same, 111, settings, limited],
    [capped, same, 109, settings, limited],
    [freeze({ ...last, finishedAt: max }), same, max, freeze({ cooldownMs: 1, emptyPassLimit: max }),
      { ...cooldown, wakeAt: max + 1 }],
  ];
  for (const [prior, view, now, options, expected] of decisions) {
    assert.deepEqual(passAllowed(prior, view, now, options), expected);
  }
  for (const view of changes) {
    assert.deepEqual(passAllowed(capped, view, 110, settings), allowed);
    assert.deepEqual(passAllowed(capped, view, 109, settings), cooldown);
  }

  const badNumbers = [-1, 0.5, NaN, Infinity, '1', max + 1];
  function expectInvalid(fn: () => unknown): void {
    assert.throws(fn, (error: unknown) =>
      error instanceof Error && Object.getPrototypeOf(error) === Error.prototype &&
      error.message === 'Invalid planner pass input');
  }
  for (const field of ['cooldownMs', 'emptyPassLimit'] as const) {
    for (const value of field === 'emptyPassLimit' ? [...badNumbers, 0] : badNumbers) {
      const options = freeze({ ...settings, [field]: value });
      expectInvalid(() => Reflect.apply(passAllowed, undefined, [null, same, 0, options]));
    }
  }
  for (const value of badNumbers) {
    expectInvalid(() => Reflect.apply(passAllowed, undefined, [null, same, value, settings]));
    for (const field of ['finishedAt', 'emptyPasses']) {
      const prior = freeze({ ...capped, [field]: value });
      expectInvalid(() => Reflect.apply(passAllowed, undefined, [prior, same, 109, settings]));
    }
  }

  const existing = 'already-landed';
  let lookups = 0;
  const ids = Object.freeze(new class extends Set<string> {
    override has(id: string): boolean {
      lookups++;
      return super.has(id);
    }
  }([existing]));
  const first: ProposedGoal = freeze({
    id: 'first', title: ' First ', acceptance: 'Accept\nfirst',
    nonGoals: freeze(['Leave this alone']), dependsOn: freeze([existing]), whyNow: 'Start here',
    editableFiles: freeze(['implementations/typescript/src/Maxxing/native_planner.ts']),
    checks: freeze([freeze({ args: freeze(['--fixture-native-planner']), expectedOutput: 'PASS TypeScriptNativePlanner' })]),
  });
  const second: ProposedGoal = freeze({
    id: 'second', title: 'Second', acceptance: 'Accept second',
    nonGoals: freeze([]), dependsOn: freeze([first.id, existing]), whyNow: 'After first',
    editableFiles: freeze(['implementations/typescript/src/Maxxing/native_planner_pass.ts']),
    checks: freeze([freeze({ args: freeze(['--version']), expectedOutput: 'maxxing-typescript 0.1.0' })]),
  });
  const one = freeze<[ProposedGoal]>([first]);
  const two = freeze<[ProposedGoal, ProposedGoal]>([first, second]);
  const reason = ' No proposal\n yet ';
  const stale = freeze({ kind: 'stale' } as const);
  const invalid = freeze({ kind: 'invalid' } as const);
  const empty = freeze({ kind: 'empty', reason } as const);
  const proposedOne = freeze({ kind: 'proposed', goals: one } as const);
  const proposedTwo = freeze({ kind: 'proposed', goals: two } as const);
  const encode = (goals: readonly ProposedGoal[]) => JSON.stringify({ goals });
  const validRaw = encode(one);
  const invalidRaw = encode([{ ...first, id: existing }]);

  function checkReply(after: PassView, raw: string, expected: PassOutcome): void {
    assert.deepEqual(settlePass(before, after, raw, ids), expected);
    assert.deepEqual([...ids], [existing]);
  }

  // Both replies reach an ID lookup when the view matches.
  for (const after of changes) {
    for (const raw of [validRaw, invalidRaw]) {
      checkReply(after, raw, stale);
      assert.equal(lookups, 0);
    }
  }
  for (const [raw, expected] of [
    [invalidRaw, invalid],
    ['{', invalid],
    [JSON.stringify({ goals: [], reason }), empty],
    [validRaw, proposedOne],
    [encode(two), proposedTwo],
  ] as const) {
    checkReply(same, raw, expected);
  }

  const stamp = 125;
  const different = changes.map(view => freeze({ ...last, ...view }));
  for (const [outcome, resetCount, carriedCount] of [
    [stale, 0, 1],
    [invalid, 1, 2],
    [empty, 1, 2],
    [proposedOne, 1, 2],
    [proposedTwo, 1, 2],
  ] as const) {
    for (const [prior, emptyPasses] of [
      [null, resetCount], [last, carriedCount],
      [different[0], resetCount], [different[1], resetCount],
    ] as const) {
      assert.deepEqual(recordPass(prior, before, outcome, stamp), { ...before, finishedAt: stamp, emptyPasses });
    }
  }
  const maxCount = freeze({ ...last, finishedAt: -1, emptyPasses: max });
  assert.deepEqual(recordPass(maxCount, before, empty, max), {
    ...before, finishedAt: max, emptyPasses: max + 1,
  });
  assert.deepEqual(recordPass(null, before, stale, 0), { ...before, finishedAt: 0, emptyPasses: 0 });
  for (const value of badNumbers) {
    expectInvalid(() => Reflect.apply(recordPass, undefined, [null, before, stale, value]));
    const prior = freeze({ ...last, emptyPasses: value });
    expectInvalid(() => Reflect.apply(recordPass, undefined, [prior, before, proposedOne, stamp]));
  }

  for (const [input, snapshot] of snapshots) assert.deepEqual(input, snapshot);
}
