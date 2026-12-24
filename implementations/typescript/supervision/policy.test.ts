import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { targetWatchInputs } from '../src/Maxxing/native_target_loop.ts';
import { classify, decide, type Observation } from './policy.ts';
import { approvalOrder, watchInputs, watchRetry, describeTargetChecks, runLoop, watchRepository } from '../src/Maxxing/native_loop.ts';
import { BudgetExhausted, EngineFailure } from '../src/Maxxing/native_failures.ts';
import { openEngineEvents } from '../src/Maxxing/native_events.ts';
import { openOperatorGate } from '../src/Maxxing/native_operator_gate.ts';
import { readEvents } from '../src/Maxxing/native_operator_state.ts';
import { parseTargetQueue } from '../src/Maxxing/native_target_manifest.ts';

const now=2_000_000;
const clean:Observation={held:false,active:false,approval:false,invalid:false,backoff:false,ready:0,blocked:0,
  escalated:0,pending:0,verified:true,unchanged:true,interrupted:false,emptyPasses:0,lastPass:0,failures:0,lastLaunch:0};

test('new ready work skips idle planning waits but respects every stop',()=>{
  assert.equal(decide({...clean,lastLaunch:now},now),'plan');
  const ready={...clean,ready:1,lastPass:now,emptyPasses:3};
  assert.equal(decide(ready,now),'dispatch');
  for (const stop of ['held','active','approval','invalid','backoff','interrupted']) {
    assert.notEqual(decide({...ready,[stop]:true},now),'dispatch');
  }
  for(const field of ['verified','unchanged']) assert.equal(decide({...ready,[field]:false},now),'inspect-evidence');
  assert.equal(decide({...clean,lastPass:now},now),'planner-cooldown');
  assert.equal(decide({...clean,emptyPasses:3},now),'rest');
  assert.equal(decide({...clean,pending:1},now),'decision');
  assert.equal(decide({...ready,failures:1,lastLaunch:now},now),'retry-wait');
  assert.equal(decide({...ready,failures:1,lastLaunch:now-600000},now),'recover');
  assert.equal(decide({...ready,failures:2},now),'inspect-recovery');
  assert.equal(classify([{kind:'goal.landed'},{kind:'health.finished',outcome:'uncertain'}]),'failure');
  assert.equal(classify([{kind:'engine.started'}]),'unknown');
});

test('successive supervised batches admit distinct contracts without waiting for the planning timer',async()=>{
  const state=new Map<string,unknown>(), landed=new Set<string>();
  const path='src/report.ts';
  const checks=[['node','-e','x'.repeat(75000)]];
  const settings={branch:'main',editable:[path],protected:[],checks,health:[['true']],landing:'local' as const};
  const reviewer={provider:'copilot',model:'reviewer',effort:'low'} as const;
  let calls=0;
  async function run(outage=false){
    return runLoop([],{
      readLanded:()=>landed,
      runGoal(id,goal){
        if(outage) throw new Error('Provider unavailable');
        const queue={goals:[goal],openAiCallsPerDay:0,openAiBuilder:{provider:'openai',model:'a',effort:'low'},
          copilotBuilder:{...reviewer,model:'builder'},copilotReviewer:reviewer};
        assert.equal(parseTargetQueue(Buffer.from(JSON.stringify(queue)),settings).goals[0].id,id);
        landed.add(id);
      },reportFailure(_id,e){if(!outage)throw e;},
    },{
      continuous:true,objective:'Improve reporting',reviewer,manifestGoals:[],target:{scope:p=>p===path,checks,workspace:true},
      readTip:()=>String(landed.size).padStart(40,'a'),readObjective:()=>'Improve reporting',
      readTree:()=>({paths:[path],sizes:new Map([[path,800]])}),now:()=>now,
      readFailures:()=>null,readState:k=>state.get(k),writeState(k,v){state.set(k,v);},
      async infer(_,prompt){
        assert(!prompt.includes('x'.repeat(1000)));
        if(++calls>2) return JSON.stringify({goals:[],reason:'done'});
        return JSON.stringify({goals:[{id:'report-'+calls,title:'Report',acceptance:'Report outcomes',
          whyNow:'Friction',nonGoals:[],checks:[],editableFiles:[path],contextFiles:[],dependsOn:[]}]});
      },
    });
  }
  assert.equal((await run()).again,true); assert.deepEqual([...landed],['report-1']);
  assert.equal((await run()).again,true); assert.deepEqual([...landed],['report-1','report-2']);
  assert.ok(!(await run()).again);
  const skipped=await run();
  assert.equal(skipped.line,'plan skipped: cooldown');
  assert.equal(skipped.wakeAt,now+600000);
  assert.equal(calls,3);
  state.clear(); landed.clear(); calls=0;
  const failed=await run(true);
  assert.equal(failed.line,'plan skipped: retry-pending');
  assert.ok(!failed.again);
  assert.equal(landed.size,0);
  assert.notDeepEqual(describeTargetChecks(checks),describeTargetChecks([['node','-e','y'.repeat(75000)]]));
  assert.deepEqual(describeTargetChecks([['true']]),[['true']]);
});

test('watch notices a late request, ignores its consumption, then wakes on an in-place goal edit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-wake-'));
  const goals = join(root, '.maxxing/goals');
  const goal = join(goals, 'example.md');
  const settings = join(root, 'settings.json');
  const retry = join(root, 'retry-requests/example.json');
  const drain = () => writeFileSync(join(root, 'drain.json'), '{}');
  const limit = setTimeout(drain, 5000);
  let edit: ReturnType<typeof setTimeout> | undefined;
  try {
    mkdirSync(goals, { recursive: true });
    mkdirSync(join(root,'retry-requests'));
    writeFileSync(goal, 'old');
    const files = targetWatchInputs(root, goals, settings);
    const original = files.inputs();
    writeFileSync(join(root,'.maxxing/hills.md'), 'new hill');
    assert.notEqual(files.inputs(), original);
    const initialTip = files.tip();
    writeFileSync(join(root, 'packed-refs'), 'changed');
    assert.notEqual(files.tip(), initialTip);
    let edited = false, passes = 0;
    await watchRepository(async () => {
      switch (++passes) {
        case 1: writeFileSync(retry, '{}'); break;
        case 2:
          rmSync(retry);
          edit = setTimeout(() => { writeFileSync(goal, 'new content'); edited = true; }, 50);
          break;
        case 3:
          assert.ok(edited, 'consuming a retry should not wake the watcher');
          drain();
          break;
        default: assert.fail('unexpected extra pass');
      }
      return 0;
    }, root, files);
    assert.equal(passes, 3);
  } finally {
    clearTimeout(limit);
    clearTimeout(edit);
    rmSync(root, { recursive: true, force: true });
  }
});

test('queue edits release an approval wait and invalidate its candidate', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-held-'));
  const manifest = join(root, 'queue.json');
  let passes = 0;
  const drain = () => writeFileSync(join(root, 'drain.json'), '{}');
  const limit = setTimeout(drain, 3000);
  try {
    mkdirSync(join(root, '.git'));
    writeFileSync(manifest, 'old');
    await watchRepository(async (signal, refresh) => {
      if (++passes === 1) {
        const gate = openOperatorGate(root, openEngineEvents(root), signal, refresh);
        const result = await runLoop(['human','stale'].map(id => ({id, dependsOn:[]})), {
          readLanded: () => new Set(),
          async runGoal(id) {
            assert.equal(id,'human');
            const waiting = gate.approve(id, 'a'.repeat(32), 'b'.repeat(40));
            writeFileSync(manifest, 'new automatic work');
            await waiting;
          },
          reportFailure(_id, error) { assert.equal((error as EngineFailure).category, 'superseded'); },
        });
        assert.equal(result.again,true);
        return result;
      } else drain();
      return 0;
    }, root, watchInputs(root, manifest));
    assert.equal(passes, 2);
    assert.deepEqual(readEvents(root).map(e => e.kind), ['approval.requested','approval.cancelled']);
  } finally {
    clearTimeout(limit);
    rmSync(root, { recursive: true, force: true });
  }
});

test('a fenced watcher waits for a wake and integrity failures still exit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-lease-'));
  let calls = 0;
  const stop = setTimeout(() => writeFileSync(join(root, 'drain.json'), '{}'), 100);
  try {
    await watchRepository(async () => {
      if (++calls === 1) throw new Error('Queue lock failed (75)');
      assert.ok(calls <= 2);
      return 0;
    }, root);
    assert.equal(calls, 2);
    await assert.rejects(watchRepository(async () => { throw new Error('Invalid failures.json'); }, root), /Invalid failures/);
  } finally {
    clearTimeout(stop);
    rmSync(root, { recursive: true, force: true });
  }
});

test('a ref advance inside the last scan wakes a watcher without a file edit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-tip-'));
  const drain = () => writeFileSync(join(root, 'drain.json'), '{}');
  const limit = setTimeout(drain, 2500);
  let tip = 'first', passes = 0;
  try {
    await watchRepository(async () => {
      if (++passes === 1) tip = 'second';
      else drain();
      return 0;
    }, root, { inputs: () => 'unchanged', tip: () => tip });
    assert.equal(passes, 2);
  } finally {
    clearTimeout(limit);
    rmSync(root, { recursive: true, force: true });
  }
});

test('only a verified advance breaks consecutive recovery failures', () => {
  const retry = { kind: 'plan.skipped', category: 'retry-pending' };
  const failed = { kind: 'attempt.failed', category: 'patch-failed' };
  assert.equal(classify([{ kind: 'goal.landed' }, failed, retry]), 'landed');
  assert.equal(classify([failed, retry]), 'failure');
  assert.equal(classify([{ kind:'goal.landed' }, failed, { kind:'goal.escalated' }]), 'landed');
  for (const kind of ['plan.failed','plan.finished','provider.outage']) {
    const failure = {kind, outcome:'failed'};
    assert.equal(classify([{kind:'goal.landed'}, failure]), 'landed');
    assert.equal(classify([failure]), 'failure');
  }
  for (const kind of ['engine.paused','engine.draining']) assert.equal(classify([{ kind }]), 'wait');
  assert.equal(classify([{ kind: 'plan.skipped', category: 'escalations-pending' }]), 'wait');
  assert.equal(classify([{ kind: 'engine.started' }]), 'unknown');
});

test('an exhausted direct build releases the queue until its rolling reservation expires', async () => {
  const events: {kind:string; category?:string; retryAt?:number}[] = [];
  const due = now + 86400000;
  const result = await runLoop([{ id: 'limited', dependsOn: [] }], {
    readLanded: () => new Set(),
    runGoal() { throw new BudgetExhausted(due); }, reportFailure() {},
  }, undefined, undefined, {
    events: { emit: (e: typeof events[number]) => events.push(e), begin() {} } as never, history: {} as never,
  });
  assert.equal(result.wakeAt, due);
  assert.deepEqual(events.map(e => [e.kind, e.category, e.retryAt]), [
    ['goal.deferred','budget-exhausted',due], ['plan.skipped','budget-exhausted',undefined],
  ]);
  assert.equal(classify(events), 'budget');
  assert.equal(decide({...clean,ready:1,budgetUntil:due}, due-1), 'retry-wait');
  assert.equal(decide({...clean,ready:1,budgetUntil:due}, due), 'dispatch');
});

test('a retryable automatic sibling goes before opening a human wait', async () => {
  const spec = [{ id:'human', approval:'human' as const, editableFiles:['a'] }, { id:'automatic', editableFiles:['b'] }];
  const done = new Set<string>(), order: string[] = [];
  const pass = () => runLoop(spec.map(({id}) => ({id, dependsOn:[]})), {
    readLanded: () => done, approvalLast: approvalOrder(spec), retryAt: () => now+15000,
    runGoal(id) {
      order.push(id);
      if (order.length === 1) throw new EngineFailure('patch-failed', 'bad patch');
      done.add(id);
    }, reportFailure() {},
  });
  assert.equal((await pass()).wakeAt, now+15000);
  assert.deepEqual(order,['automatic']);
  await pass();
  assert.deepEqual(order,['automatic','automatic','human']);
});

test('automatic siblings finish before a human wait, with dependencies intact', async () => {
  const spec = [
    { id: 'human', approval: 'human' as const, editableFiles: ['x'] },
    { id: 'child', editableFiles: ['y'] },
    { id: 'first', editableFiles: ['z'] },
    { id: 'second', editableFiles: ['w'] },
  ];
  const done = new Set<string>();
  await runLoop(spec.map(({ id }) => ({ id, dependsOn: id === 'child' ? ['human'] : [] })), {
    readLanded: () => done, approvalLast: approvalOrder(spec),
    runGoal(id) { done.add(id); }, reportFailure(_id, e) { throw e; },
  });
  assert.deepEqual([...done], ['first', 'second', 'human', 'child']);
});

test('both watches see updated goals, and inconclusive health waits for fresh evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-health-'));
  const goals = join(root, '.maxxing/goals');
  const drain = join(root, 'drain.json');
  const limit = setTimeout(() => writeFileSync(drain,'{}'), 3000);
  try {
    mkdirSync(goals, { recursive: true });
    const goal = join(goals, 'goal.md');
    writeFileSync(goal, 'old');
    const self = watchInputs(root, goals);
    const target = targetWatchInputs(root, goals, join(root, 'settings.json'));
    const before = target.inputs();
    let passes = 0;
    const result = await watchRepository(async () => {
      if (++passes === 1) {
        writeFileSync(goal, 'corrected');
        throw new EngineFailure('unverified-base', 'uncertain baseline');
      }
      assert.equal(passes, 2);
      assert.notEqual(target.inputs(), before);
      writeFileSync(drain, '{}');
      return 0;
    }, root, self);
    assert.equal(result, 0);
    assert.equal(passes, 2);
  } finally {
    clearTimeout(limit);
    rmSync(root, { recursive:true, force:true });
  }
});

test('planner outage wakes at the provider deadline without spending an empty pass', async () => {
  let calls = 0;
  const result = await runLoop([], {
    readLanded: () => new Set(), runGoal() { assert.fail(); }, reportFailure() { assert.fail(); },
    retryAt: watchRetry({ nextRetry: () => now + 15000 }),
  }, {
    continuous: true, watch: true, objective: 'Test retry', manifestGoals: [],
    reviewer: { provider: 'copilot', model: 'fixture-reviewer', effort:'medium' },
    readTip: () => 'f'.repeat(40), readObjective: () => 'Test retry', readTree: () => [],
    readFailures: () => null, readState: () => undefined, writeState() { assert.fail(); },
    now: () => now, async infer() { calls++; throw new EngineFailure('provider-outage','unavailable'); },
  });
  assert.equal(calls, 1);
  assert.equal(result.wakeAt, now + 15000);
});
