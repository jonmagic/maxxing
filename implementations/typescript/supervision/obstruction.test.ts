import assert from 'node:assert/strict';
import test from 'node:test';
import { obstruction } from './obstruction.ts';

const oid = (character: string) => character.repeat(40);
const [first, second, third, fourth, main, audit] = ['1', '2', '3', '4', 'a', 'b'].map(oid);
const now = 1_800_000;
const auditBranch = 'maxxing/landings';
const source = { stage: 'blocked', reason: 'review', next: 'inspect-source' };
const policy = { stage: 'blocked', reason: 'typescript-only', next: 'retain-typescript-only-until-replacement-contract' };
const checkStop = { stage: 'blocked', reason: 'checks', next: 'fix-checks', lastAction: 'inspect' };

function pair(candidate: string, goalId: string, landedAt: number, mainFields = {}, auditFields = mainFields) {
  const identity = { candidate, goalId, landedAt, attemptId: 'a'.repeat(32), contractHash: 'b'.repeat(64) };
  const pending = { stage: 'awaiting-integration', lastAction: 'observe', reason: null, next: 'integrate', attempts: 0, retryAt: 0 };
  return [{ ...identity, ...pending, destination: 'main', ...mainFields },
    { ...identity, ...pending, destination: auditBranch, ...auditFields }];
}

function report(rows: unknown[], tip = first) {
  return { version: 1, tip, observedAt: now, main, audit, rows };
}

test('groups source descendants while counting separate main stops and policy holds', () => {
  const rows = [...pair(fourth, 'policy-hold', 4, policy, source), ...pair(third, 'another-stop', 3, checkStop, {}),
    ...pair(second, 'follower', 2, source), ...pair(first, 'root-goal', 1, source)];
  const snapshot = { ...report(rows, fourth), inspection: { candidate: first, check: 'privacy', detail: 'private diagnostic' } };
  const result = obstruction(snapshot, fourth, now);
  assert.match(result!.key, /^[0-9a-f]{64}$/);
  assert.deepEqual(result, {
    key: result!.key, candidate: first, goalId: 'root-goal', landedAt: 1, destinations: ['main', auditBranch],
    reason: 'review', lastAction: 'observe', check: 'privacy', affected: 3, followers: ['follower', 'policy-hold'],
    policyHolds: 1, independent: 1,
  });
  assert.equal(obstruction(report(rows, fourth), fourth, now)?.check, 'source-unknown');
});

test('a main-only stop on a source follower remains independent', () => {
  const rows = [...pair(first, 'root', 1, {}, source), ...pair(second, 'other', 2, checkStop, source)];
  const result = obstruction(report(rows, second), second, now);
  assert.deepEqual(result?.destinations, [auditBranch]);
  assert.equal(result?.affected, 2);
  assert.equal(result?.independent, 1);
});

test('a concrete main stop can be selected, with a separate source root counted', () => {
  const rows = [...pair(second, 'source-root', 2, source), ...pair(first, 'checks-stop', 1, checkStop, {})];
  const result = obstruction(report(rows, second), second, now);
  assert.equal(result?.candidate, first);
  assert.equal(result?.check, 'unspecified');
  assert.deepEqual(result?.destinations, ['main']);
  assert.equal(result?.affected, 1);
  assert.deepEqual(result?.followers, []);
  assert.equal(result?.independent, 1);
});

test('a key changes with direct facts and survives report and descendant churn', () => {
  const root = pair(first, 'root-goal', 1, source);
  const baseline = { ...report(root), inspection: { candidate: first, check: 'privacy' } };
  const key = obstruction(baseline, first, now)?.key;
  const churn = { ...baseline, tip: third, observedAt: now - 100, main: oid('c'), audit: oid('d'), policyVersion: 'private',
    rows: [...root.map(row => ({ ...row, landedAt: 2, attempts: 1, commandOutput: 'private' })).reverse(),
      ...pair(second, 'follower', 3, source), ...pair(third, 'ordinary', 4)] };
  assert.equal(obstruction(churn, third, now)?.key, key);
  assert.notEqual(obstruction({ ...baseline, inspection: { candidate: first, check: 'patch-proof' } }, first, now)?.key, key);
  assert.notEqual(obstruction(report(pair(first, 'root-goal', 1, {}, source)), first, now)?.key, key);
});

test('bounds follower samples while counting all distinct source candidates', () => {
  const followers = Array.from({ length: 16 }, (_, i) => pair(i.toString(16).padStart(40, 'f'), `follower-${i}`, i + 2, source));
  const result = obstruction(report([...pair(first, 'root', 1, source), ...followers.flat()]), first, now);
  assert.equal(result?.affected, 17);
  assert.deepEqual(result?.followers, Array.from({ length: 8 }, (_, i) => `follower-${i}`));
});

test('returns null for delivery, pending publication and automatic or policy waits', () => {
  const published = { stage: 'published', next: 'none', lastAction: 'confirm' };
  const delivered = pair(first, 'delivered', 1, { ...published, integrated: second, confirmed: main },
    { ...published, integrated: first, confirmed: audit });
  assert.equal(obstruction(report(delivered), first, now), null);
  const waits = [
    {}, { stage: 'awaiting-publication', next: 'confirm', lastAction: 'push', base: main, integrated: second },
    { reason: 'unconfirmed', next: 'retry', lastAction: 'confirm', attempts: 1, retryAt: now + 1 },
    { reason: 'changed', next: 'reintegrate' }, { stage: 'blocked', reason: 'hold', next: 'wait-for-release' }, policy,
    { stage: 'blocked', reason: 'prerequisites', next: 'await-verified-prerequisites' },
  ];
  for (const state of waits) assert.equal(obstruction(report(pair(first, 'wait', 1, state, {})), first, now), null);
});

test('fails closed on report, pair, proof and inspection contradictions', () => {
  const [left, right] = pair(first, 'root', 1, source);
  const valid = report([left, right]);
  const published = { stage: 'published', next: 'none', reason: null, lastAction: 'confirm', integrated: first };
  const invalid = [
    undefined, { ...valid, unavailable: true }, { ...valid, observedAt: now - 600_001 }, { ...valid, observedAt: now + 1 },
    { ...valid, main: 'a' }, { ...valid, tip: second }, report(pair(second, 'other', 2)),
    report([left]), report([left, left]), report([left, right, right]),
    report([left, { ...right, goalId: 'other' }]), report([left, { ...right, landedAt: 2 }]),
    report([left, { ...right, attemptId: 'c'.repeat(32) }]), report([left, { ...right, contractHash: 'c'.repeat(64) }]),
    report([left, { ...right, attempts: undefined }]), report([left, { ...right, next: 'private reason text' }]),
    report([left, { ...right, ...published, confirmed: main }]),
    report([left, { ...right, ...published, integrated: second, confirmed: audit }]),
    report([{ ...left, ...published, integrated: undefined, confirmed: main }, right]),
    { ...valid, inspection: { candidate: second, check: 'privacy' } },
    { ...valid, inspection: { candidate: first, check: 'private review text' } },
    { ...report(pair(first, 'pending', 1)), inspection: { candidate: first, check: 'review' } },
  ];
  for (const snapshot of invalid) assert.throws(() => obstruction(snapshot, first, now), { message: 'Invalid delivery report' });
  assert.ok(obstruction({ ...valid, observedAt: now - 600_000 }, first, now));
});

test('the withdrawn parent carries a rollback stop even when the reversal has no row',()=>{
  const withdrawn=pair(first,'withdrawn',1,{stage:'blocked',reason:'review',next:'inspect-rollback'});
  for(const input of [report(withdrawn),report([...withdrawn,...pair(third,'later',3,source)],third)]){
    const root=obstruction(input,input.tip,now)!;
    assert.equal(root.check,'rollback');
    assert.equal(root.candidate,first);
    assert.deepEqual(root.destinations,['main',auditBranch]);
  }
  assert.throws(()=>obstruction({...report(withdrawn),inspection:{candidate:second,check:'rollback'}},first,now));
});
