import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectDelivery } from './delivery.ts';

const id = (c: string) => c.repeat(40);
const TIP = id('a');
const NOW = 1_700_000_000_000;
const MAIN = id('b');
const AUDIT = id('c');

const row = (over: Record<string, unknown> = {}) => ({
  goalId: 'goal-one', candidate: TIP, destination: 'main', landedAt: NOW - 5000, stage: 'private',
  lastAction: 'observe', reason: null, retryAt: 0, ...over,
});
const report = (rows: unknown[], over: Record<string, unknown> = {}) => ({
  version: 1, tip: TIP, observedAt: NOW - 1000, main: MAIN, audit: AUDIT, rows, ...over,
});

test('private-only row is outstanding and shortened', () => {
  const out = projectDelivery(report([row({ secret: 'token=abc' })]), TIP, NOW)!;
  assert.equal(out.stale, false);
  assert.equal(out.main, MAIN.slice(0, 12));
  assert.equal(out.audit, AUDIT.slice(0, 12));
  assert.equal(out.pending, 1);
  assert.equal(out.decisions, 0);
  assert.equal(out.items[0].candidate, TIP.slice(0, 12));
  assert.equal(out.items[0].next, 'Wait for integration');
  assert.equal(JSON.stringify(out).includes('token'), false);
});

test('confirmed published rows are excluded; unconfirmed are not', () => {
  const pub = row({ candidate: id('d'), stage: 'published', integrated: id('e'), confirmed: MAIN });
  const out = projectDelivery(report([row(), pub]), TIP, NOW)!;
  assert.equal(out.pending, 1);
  assert.equal(projectDelivery(report([row(), { ...pub, confirmed: id('f') }]), TIP, NOW), null);
  assert.equal(projectDelivery(report([row(), { ...pub, integrated: undefined }]), TIP, NOW), null);
});

test('audit published requires integrated equal candidate and audit confirmation', () => {
  const pub = row({ candidate: id('d'), destination: 'maxxing/landings', stage: 'published', integrated: id('d'), confirmed: AUDIT });
  assert.equal(projectDelivery(report([row(), pub]), TIP, NOW)!.pending, 1);
  assert.equal(projectDelivery(report([row(), { ...pub, integrated: id('e') }]), TIP, NOW), null);
  assert.equal(projectDelivery(report([row(), { ...pub, confirmed: MAIN }]), TIP, NOW), null);
});

test('stale report is flagged', () => {
  const out = projectDelivery(report([row()], { observedAt: NOW - 600_001 }), TIP, NOW)!;
  assert.equal(out.stale, true);
  assert.equal(projectDelivery(report([row()], { observedAt: NOW - 600_000 }), TIP, NOW)!.stale, false);
});

test('retry, decisions and reason labels', () => {
  const rows = [
    row({ candidate: id('1'), stage: 'blocked', reason: 'transient', retryAt: NOW + 5 }),
    row({ candidate: id('2'), stage: 'blocked', reason: 'approval' }),
    row({ candidate: id('3'), stage: 'blocked', reason: 'policy' }),
    row({ candidate: id('4'), stage: 'blocked', reason: 'checks' }),
    row({ candidate: id('5'), stage: 'blocked', reason: 'conflict' }),
    row({ candidate: id('6'), stage: 'blocked', reason: 'review' }),
    row({ candidate: id('7'), stage: 'blocked', reason: 'exhausted' }),
    row({ candidate: id('8'), stage: 'blocked', reason: 'prerequisites' }),
    row({ candidate: id('9'), stage: 'blocked', reason: 'hold' }),
    row({ candidate: id('0'), stage: 'awaiting-publication', reason: 'unconfirmed' }),
    row({ candidate: id('d'), stage: 'verified' }),
  ];
  const out = projectDelivery(report([row(), ...rows]), TIP, NOW)!;
  assert.equal(out.decisions, 2);
  const by = (c: string) => out.items.find((i) => i.candidate === c.repeat(12))!;
  assert.equal(by('1').next, 'Wait for automatic retry');
  assert.equal(by('1').retryAt, NOW + 5);
  assert.equal(by('2').decision, true);
  assert.match(by('2').next, /approval or branch policy decision/);
  assert.equal(by('4').next, 'Repair checks');
  assert.equal(by('5').next, 'Resolve conflict');
  assert.equal(by('6').next, 'Request fresh independent review');
  assert.equal(by('7').next, 'Investigate exhausted attempts or evidence');
  assert.equal(by('8').next, 'Wait for prerequisites');
  assert.equal(by('9').next, 'Wait for recheck hold');
  assert.equal(by('0').next, 'Wait for remote readback');
  assert.equal(by('d').next, 'Wait for publisher');
  assert.equal(by('4').decision, false);
});

test('two goals on both branches, oldest first', () => {
  const rows = [
    row({ goalId: 'goal-two', destination: 'maxxing/landings', landedAt: NOW - 10 }),
    row({ goalId: 'goal-two', landedAt: NOW - 9000 }),
    row({ goalId: 'goal-one', candidate: id('d'), destination: 'maxxing/landings', landedAt: NOW - 100 }),
    row({ goalId: 'goal-one', candidate: id('d'), landedAt: NOW - 500 }),
  ];
  const out = projectDelivery(report(rows), TIP, NOW)!;
  assert.equal(out.pending, 4);
  assert.deepEqual(out.items.map((i) => i.landedAt), [NOW - 9000, NOW - 500, NOW - 100, NOW - 10]);
  assert.deepEqual(new Set(out.items.map((i) => i.destination)), new Set(['main', 'maxxing/landings']));
});

test('rejects malformed, duplicate, mismatched and unsafe data', () => {
  const bad = (r: unknown, tip = TIP) => assert.equal(projectDelivery(r, tip, NOW), null);
  bad(null);
  bad('x');
  bad([]);
  bad(report([]));
  bad(report([row()], { version: 2 }));
  bad(report([row()], { tip: id('f') }));
  bad(report([row()]), id('f'));
  bad(report([row({ candidate: id('d') })]));
  bad(report([row(), row()]));
  bad(report([row()], { main: MAIN.toUpperCase() }));
  bad(report([row()], { audit: 'abc' }));
  bad(report([row()], { observedAt: 1.5 }));
  bad(report([row()], { observedAt: NOW + 1 }));
  bad(report([row({ goalId: 'Bad Goal' })]));
  bad(report([row({ goalId: 'a'.repeat(129) })]));
  bad(report([row({ goalId: '<script>' })]));
  bad(report([row({ destination: 'other' })]));
  bad(report([row({ stage: 'done' })]));
  bad(report([row({ lastAction: 'rm -rf /' })]));
  bad(report([row({ reason: 'free text' })]));
  bad(report([row({ lastAction: undefined })]));
  bad(report([row({ retryAt: -1 })]));
  bad(report([row({ landedAt: Number.MAX_SAFE_INTEGER + 1 })]));
  bad(report([row({ landedAt: '5' })]));
  bad(report([row({ integrated: 'nothex' })]));
  bad(report([row({ confirmed: 7 })]));
  bad(report(Array.from({ length: 2049 }, (_, i) => row({ candidate: i.toString(16).padStart(40, '0') }))));
  bad(report([row(), null]));
});

test('accepts the maximum row count', () => {
  const rows = Array.from({ length: 2047 }, (_, i) => row({ candidate: (i + 1).toString(16).padStart(40, '0') }));
  assert.equal(projectDelivery(report([row(), ...rows]), TIP, NOW)!.pending, 2048);
});

test('a retained TypeScript-only hold stays visible without asking for another decision', () => {
  const out = projectDelivery(report([row({ stage: 'blocked', reason: 'typescript-only' })]), TIP, NOW)!;
  assert.equal(out.pending, 1);
  assert.equal(out.decisions, 0);
  assert.equal(out.items[0].reason, 'Original checks require Go');
  assert.equal(out.items[0].next, 'Keep blocked under the TypeScript-only instruction');
});

import { obstruction } from '../implementations/typescript/supervision/obstruction.ts';

test('one delivery obstacle with a bound operator handoff, with no private prose or control',()=>{
  const input=report([TIP,id('f')].flatMap((candidate,i)=>['main','maxxing/landings'].map(destination=>
    row({candidate,destination,attemptId:'1'.repeat(32),contractHash:'2'.repeat(64),goalId:'goal-'+i,
      landedAt:NOW-100+i,attempts:0,stage:'blocked',reason:'review',next:'inspect-source'}))),
    {tip:id('f'),inspection:{candidate:TIP,check:'parent'}});
  const key=obstruction(input,id('f'),NOW)!.key;
  const view=projectDelivery(input,id('f'),NOW,{kind:'proposal',key,next:'PRIVATE'})!;
  assert.equal(view.obstacle?.affected,2);
  assert.equal(view.obstacle?.owner,'Delivery operator');
  assert.equal(view.decisions,0);
  assert(!JSON.stringify(view).includes('PRIVATE'));
  assert.equal(projectDelivery(input,id('f'),NOW,{kind:'proposal',key:'stale'})?.obstacle?.owner,'MAXXING');
  assert.equal(projectDelivery(input,id('f'),NOW+600001)?.obstacle,undefined);
});

test('withdrawn landing remains visible when a reversal is outside the delivery rows',()=>{
  const data=report(['main','maxxing/landings'].map(destination=>row({destination,attemptId:'1'.repeat(32),
    contractHash:'2'.repeat(64),attempts:0,stage:'blocked',reason:'review',next:'inspect-rollback'})));
  assert.equal(projectDelivery(data,TIP,NOW)?.obstacle?.check,'rollback');
});
