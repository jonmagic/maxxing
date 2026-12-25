import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownership } from './ownership.ts';

test('only completed autonomous runs with matching build and independent review count',async()=>{
  const root=mkdtempSync(join(tmpdir(),'maxxing-roles-'));
  try {
    mkdirSync(join(root,'dispatch'));
    mkdirSync(join(root,'demo/state'),{recursive:true});
    const now=Date.now();
    const commit='a'.repeat(40);
    const contractHash='b'.repeat(64);
    const e={goalId:'new',contractHash,attemptId:'candidate',ts:new Date(now-5).toISOString()};
    const events=[
      {kind:'action.applied',ts:new Date(now-8).toISOString()},
      {...e,kind:'proposal.admitted',outcome:'admitted',provenance:{identity:contractHash,proposalId:'new',plannerPass:'pass-1',disposition:'admitted'}},
      {...e,kind:'attempt.started'},
      {...e,kind:'inference.usage',inference:{reason:'first-attempt-copilot-route'}},
      {...e,kind:'check.finished',outcome:'passed'},
      {...e,kind:'inference.usage',inference:{reason:'independent-review'}},
      {...e,kind:'review.finished',outcome:'approved'},
      {...e,kind:'health.finished',outcome:'passed'},
      {...e,kind:'attempt.succeeded',outcome:'succeeded'},
      {...e,kind:'goal.landed',outcome:'landed',commit},
    ];
    const save=(name:string,rows:unknown[])=>writeFileSync(join(root,name),rows.map(row=>JSON.stringify(row)+'\n').join(''));
    const tally=async (rows:unknown[])=>{
      save('demo/state/events.jsonl',rows);
      return (await ownership(root,'demo',now))!;
    };
    assert.equal((await tally(events)).unassisted,0);
    const start={project:'demo',event:'launch',mode:'autonomous',actor:'maxxing',at:new Date(now-10).toISOString()};
    const finish={...start,event:'return',at:new Date(now-1).toISOString(),code:0,commits:[commit]};
    save('dispatch/journal.jsonl',[start,finish]);
    const observed=await tally([...events,events.at(-1)]);
    assert.equal(observed.unassisted,1);
    assert.equal(observed.landed,1);
    assert.equal(observed.reported,false);
    const base='c'.repeat(40);
    const previous={...e,kind:'goal.landed',outcome:'landed',commit:base,ts:new Date(now-86400001).toISOString()};
    const guided={project:'demo',actor:'operator',event:'planning-intervention',at:new Date(now-11).toISOString(),base};
    save('dispatch/journal.jsonl',[guided,start,finish]);
    const helped=await tally([previous,...events]);
    assert.equal(helped.unassisted,0);
    assert.equal(helped.last?.assisted,true);
    assert.equal(helped.verified,1);
    assert.equal((await tally([{...previous,commit:'d'.repeat(40)},...events])).unassisted,1);
    save('dispatch/journal.jsonl',[start,finish,{...guided,at:new Date(now).toISOString(),plannerPass:'pass-1'}]);
    assert.equal((await tally(events)).unassisted,0);
    save('dispatch/journal.jsonl',[start,finish,{...guided,plannerPass:'pass-2'}]);
    assert.equal((await tally([previous,...events])).unassisted,1);
    save('dispatch/journal.jsonl',[start,finish]);
    for (const reason of ['fallback-after-outage','fallback-after-inference-failure','retry-claude-route','first-attempt-openai-reservation','unknown-route']) {
      const routed=events.map((r,i)=>i===3?{...r,inference:{reason}}:r);
      assert.equal((await tally(routed)).unassisted,reason==='unknown-route'?0:1);
    }
    for(let i=1;i<events.length;i++) assert.equal((await tally(events.filter((_,j)=>j!==i))).unassisted,0);
    assert.equal((await tally(events.map((x,i)=>i===5?{...x,attemptId:'other'}:x))).unassisted,0);
    assert.equal((await tally([...events.slice(0,-1),{...e,kind:'action.applied'},events.at(-1)])).unassisted,0);
    const reordered=events.slice();
    [reordered[3],reordered[5]]=[reordered[5],reordered[3]];
    assert.equal((await tally(reordered)).verified,0);
    assert.equal((await tally([...events.slice(0,-1),{...events.at(-1),outcome:'failed'}])).landed,0);
    const long='c'.repeat(64);
    const discovery=events.map(row=>row.commit ? {...row,commit:long} : row.inference?.reason==='first-attempt-copilot-route'
      ? {...row,inference:{reason:'retry-openai-reservation'}} : row);
    discovery.splice(5,0,discovery[5]); // reviewer corrected a malformed response
    const launch={...start,mode:'discovery'};
    const proof={project:'demo',event:'verified-batch',at:new Date(now-2).toISOString(),commits:[long],code:0};
    const done={...finish,mode:'discovery',commits:[]};
    save('dispatch/journal.jsonl',[launch,proof,done]);
    const match=await tally(discovery);
    assert.deepEqual([match.landed,match.planned,match.verified,match.unassisted],[1,1,1,1]);
    const supplied=await tally(discovery.map(r=>r.kind==='proposal.admitted'?{...e,kind:'goal.queued'}:r));
    assert.deepEqual([supplied.verified,supplied.supplied,supplied.unassisted],[1,1,0]);
    for(const journal of [[launch,done,proof],[launch,proof],[proof,done],[launch,proof,{...done,code:1}],
      [launch,proof,{...done,project:'other'}],[launch,{...proof,at:start.at},done],
      [launch,proof,proof,done],[launch,{...proof,commits:[commit]},done],
      [launch,{...proof,actor:'operator'},done],[launch,proof,{...done,actor:'operator'}]]) {
      save('dispatch/journal.jsonl',journal);
      assert.equal((await tally(discovery)).unassisted,0,JSON.stringify(journal));
    }
    save('demo/ownership.jsonl',[{...e,kind:'integration',actor:'t3',commit,detail:'private'}]);
    assert.equal((await tally(events)).t3Integrations,1);
    assert(!JSON.stringify(await tally(events)).includes('private'));
    assert.equal((await ownership(root,'demo',now+86400000))!.landed,0);
    writeFileSync(join(root,'demo/state/events.jsonl'),'{');
    assert.equal(await ownership(root,'demo',now),null);
  } finally {rmSync(root,{recursive:true,force:true});}
});
