import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { run } from './publisher.ts';
import { replay } from './replay.ts';

test('reviewed replay binds the patch, parent, tree and final commit before verification',async()=>{
  const temp=mkdtempDisposableSync(join(realpathSync(tmpdir()),'maxxing-replay-check-'));
  try{
    const repo=temp.path;
    const git=(args:string[],input?:Buffer,date?:string)=>run(repo,args,false,undefined,input,date).toString().trim();
    git(['init','--bare','--template=','--initial-branch=main','.']);
    const identity=['-c','user.name=MAXXING','-c','user.email=maxxing@example.invalid','commit-tree'];
    const date='2026-12-29T00:00:00Z', message='Integrate fixture';
    const base=git([...identity,git(['write-tree']),'-m','start']);
    git(['update-ref','refs/heads/main',base]);
    const blob=git(['hash-object','-w','--stdin'],Buffer.from('approved\n'));
    git(['update-index','--add','--cacheinfo','100644',blob,'example']);
    const tree=git(['write-tree']);
    const revision=git([...identity,tree,'-p',base,'-m',message],undefined,date);
    const bytes=run(repo,['diff','--binary','--full-index','--no-renames',base,revision]);
    const patch=createHash('sha256').update(bytes).digest('hex');
    const plan={id:'example',members:['one','two'],requires:[],date,message,tree,base,revision,patch};
    const untouched=async()=>assert.fail('unexpected verification');
    for(const wrong of [{message:'changed'},{tree:base},{patch:'wrong'}])
      assert.equal((await replay(repo,{...plan,...wrong},bytes,untouched)).approved,false);
    assert.equal((await replay(repo,plan,bytes,async()=>false)).verified,false);
    assert.equal(git(['for-each-ref','refs/verified']),'');
    const verify=async(scratch:string,id:string)=>{
      assert.notEqual(scratch,repo);
      assert.equal(id,tree);
      assert.equal(run(scratch,['show',id+':example']).toString(),'approved\n');
      return true;
    };
    for(let i=0;i<2;i++){
      assert.deepEqual(await replay(repo,plan,bytes,verify),{revision,verified:true,approved:true});
      assert.equal(git(['rev-parse','refs/verified/'+revision]),revision);
      assert.equal(git(['rev-parse','main']),base);
    }
  }finally{temp.remove()}
});

import { readFileSync } from 'node:fs';
import { advertised } from './publisher.ts';
import { visit, type DeliveryHost } from './delivery.ts';

test('the worker prepares one approved group per visit and resumes without another push',async()=>{
  const temp=mkdtempDisposableSync(join(realpathSync(tmpdir()),'maxxing-groups-'));
  try{
    const folder=temp.path,store=join(folder,'private.git'),remote=join(folder,'remote.git');
    for(const dir of [store,remote])run(folder,['init','--bare','--template=','--initial-branch=main',dir]);
    const local=(...args:string[])=>run(store,args).toString().trim();
    const commit=(name:string,parent?:string)=>local('-c','user.name=MAXXING','-c','user.email=maxxing@example.invalid',
      'commit-tree',local('write-tree'),...parent?['-p',parent]:[],'-m',name);
    const base=commit('main'),a=commit('a',base),b=commit('b',a),c=commit('c',b);
    const first=commit('one',base),second=commit('two',first);
    run(remote,['fetch','--no-tags',store,base+':refs/heads/main',c+':refs/heads/maxxing/landings']);
    const items=[a,b,c].map((candidate,i)=>({candidate,goalId:'item-'+i,landedAt:i+1,attemptId:'a'.repeat(32),contractHash:'b'.repeat(64)}));
    let pushes=0,allow=false;
    const prepared:string[]=[];
    const group=(base:string,revision:string,ids:string[])=>({base,revision,
      members:Object.fromEntries(ids.map(id=>[id,revision])),certified:()=>prepared.includes(revision),
      async prepare(){prepared.push(revision);return true as const}});
    const host:DeliveryHost={store,folder,items,tip:c,auditThrough:c,historical:{},version:'test',order:[a,c],
      withdrawn:[],approvals:[group(base,first,[a,b]),group(first,second,[c])],
      authorize(){if(allow)pushes++;return allow},allowed:()=>assert.fail(),certified:()=>assert.fail(),check:async()=>assert.fail()};
    const tick=()=>visit(host,remote);
    const rows=()=>JSON.parse(readFileSync(join(folder,'delivery.json'),'utf8')).rows.filter((r:any)=>r.destination==='main');
    await tick();
    assert.equal(advertised(remote,'main'),base);
    assert.deepEqual(prepared,[first]);
    assert.deepEqual(rows().map((r:any)=>r.reason),['hold','hold',null]);
    allow=true;
    await tick();
    assert.equal(advertised(remote,'main'),first);
    assert.deepEqual(rows().map((r:any)=>r.stage),['published','published','awaiting-integration']);
    await tick();
    assert.equal(advertised(remote,'main'),second);
    await tick();
    assert.equal(pushes,2);
    assert.deepEqual(prepared,[first,second]);
    assert(rows().every((r:any)=>r.stage==='published'&&r.confirmed===second));
  }finally{temp.remove()}
});
