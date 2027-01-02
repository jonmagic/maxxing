import assert from 'node:assert/strict';
import test from 'node:test';
import { parseJson } from '../src/Maxxing/native_contracts.ts';
import { decide } from './policy.ts';
import { disposition, eligible, investigate, observed, request, type InvestigationTurn } from './investigation.ts';

const tip='a'.repeat(40);
const landing={candidate:tip,goalId:'conversion',landedAt:100,attemptId:'f'.repeat(32),contractHash:'c'.repeat(64)};
const now=1_000_000;
function sample(check:string,at=now){
  return {version:1,tip,observedAt:at,main:'b'.repeat(40),audit:'d'.repeat(40),
    inspection:{candidate:tip,check}, privateText:'CANARY',
    rows:['main','maxxing/landings'].map(destination=>({...landing,destination,stage:'blocked',lastAction:'observe',
      attempts:0,retryAt:0,reason:'review',next:'inspect-source',detail:'/private/CANARY'}))};
}
const view=(check:string,at=now)=>observed(sample(check,at),tip,at,[landing])!;
const spent={emptyPasses:3,lastPass:1,held:false,active:false,approval:false,invalid:false,backoff:false,
  ready:0,blocked:0,escalated:0,pending:0,verified:true,unchanged:true,interrupted:false,failures:0,lastLaunch:0};

test('other blocked changes are separate from the private review gate and prompt revisions grant no retry',()=>{
  for(const check of ['change-set','review','parent','metadata','scope','patch-proof','privacy']){
    const obstacle=view(check);
    const {selection,prompt}=request(obstacle);
    const {evidence}=JSON.parse(prompt);
    assert.equal(evidence.otherBlockedChanges,0);
    assert(!('independent' in evidence));
    assert.equal(evidence.deliveryStopReason,'review');
    assert.equal(evidence.sourceReviewGate,check==='change-set'?'unobserved':check==='review'?'failed':'passed');
    const prior={key:selection.key,input:'0'.repeat(64)};
    assert.notEqual(selection.input,prior.input);
    const charged={action:{investigation:prior},phase:'planning',started:1,outcome:{at:2}};
    assert.equal(eligible(obstacle,[charged],1,now),undefined);
  }
});

test('ordinary work and holds take precedence. A paid key survives interruption, restart, resolution and recurrence',async()=>{
  assert.equal(decide(spent,now),'rest');
  assert.equal(decide({...spent,ready:1},now),'dispatch');
  assert.equal(decide({...spent,held:true},now),'hold');
  assert.equal(decide({...spent,backoff:true},now),'provider-cooldown');
  let chain:InvestigationTurn[]=[];
  let admissions=0,calls=0;
  const answers:string[]=[];
  async function visit(check:string,at:number,interrupt=false){
    const current=()=>view(check,at);
    const selected=eligible(current(),chain,spent.lastPass,at);
    if(!selected)return;
    admissions++;
    const turn={action:{investigation:selected},phase:'starting',started:at} as InvestigationTurn;
    chain.unshift(turn);
    try{
      await investigate(selected,{current,parse:parseJson,
        charge(){turn.phase='planning';},
        async infer(prompt){
          assert.equal(turn.phase,'planning');
          assert(!prompt.includes('CANARY'));
          calls++;
          const {evidence}=JSON.parse(prompt);
          if(interrupt)throw Error('lost reply');
          return JSON.stringify({key:evidence.key,kind:'evidence',why:evidence.check,next:'Compare the failing check',wake:'Receipt available'});
        },
        save(reply){answers.push(reply.why);},
      });
    }finally{turn.outcome={at};chain=JSON.parse(JSON.stringify(chain));}
  }
  await visit('parent',now);
  for(let i=0;i<120;i++)await visit('parent',now+600001+i);
  await visit('metadata',now+1);
  assert.deepEqual([admissions,calls,answers],[1,1,['parent']]);
  await assert.rejects(visit('metadata',now+700000,true),/lost reply/);
  await visit('metadata',now+1400000);
  await visit('scope',now+1400000);
  assert.equal(eligible(null,chain,1,now+2100000),undefined);
  await visit('parent',now+2100000);
  assert.deepEqual([admissions,calls,answers],[3,3,['parent','scope']]);
  assert.equal(spent.emptyPasses,3);
});

test('no charge before selection, no refund after reservation, no saving superseded input',async()=>{
  const first=view('review'),changed=view('scope');
  const {selection}=request(first);
  let current=first,charges=0,calls=0;
  const io={current:()=>current,parse:parseJson,charge(){charges++;},save(){assert.fail('unexpected save');},
    async infer(){calls++;current=changed;return '{}';}};
  current=changed;
  assert.equal(await investigate(selection,io),'stale');
  assert.deepEqual([charges,calls],[0,0]);
  current=first;
  assert.equal(await investigate(selection,io),'stale');
  assert.deepEqual([charges,calls],[1,1]);
  assert.equal(eligible(first,[{started:now,phase:'planning',action:{investigation:selection}}],1,now+700000),undefined);
  assert.equal(await investigate(request(changed).selection,io),'invalid');
  assert.throws(()=>observed(sample('scope'),tip,now,[{...landing,goalId:'changed'}]));
  assert.throws(()=>observed(sample('scope'),tip,now,[]));
  assert.throws(()=>observed(sample('scope'),tip,now+600001,[landing]));
});

test('a decision is a strictly bound private proposal and cannot carry controls',()=>{
  const {key}=view('change-set');
  const valid={key,kind:'proposal',why:'Verification is incomplete',next:'Review change set evidence',wake:'Evidence restored'};
  assert.deepEqual(disposition(JSON.stringify(valid),key,parseJson),valid);
  for(const extra of [{kind:'approve'},{approved:true},{key:'wrong'},{next:'  '},{wake:'x'.repeat(501)}])
    assert.throws(()=>disposition(JSON.stringify({...valid,...extra}),key,parseJson));
  assert.throws(()=>disposition('{"kind":"goal",'+JSON.stringify(valid).slice(1),key,parseJson));
});
