import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync, realpathSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, advertised } from './publisher.ts';
import { visit } from './delivery.ts';

for(const scenario of ['approved','stale','overlap','denied','checks','outage','context','deleted','added','mode']){
  test('divergent integration '+scenario, async()=>{
    const temp=mkdtempDisposableSync(join(realpathSync(tmpdir()),'delivery-'));
    try {
      const folder=temp.path, store=join(folder,'store'), remote=join(folder,'remote');
      for(const repo of [store,remote]){
        mkdirSync(repo);
        run(repo,['init','--bare','--template=','--initial-branch=main','.']);
      }
      const path='file.ts', context='context.ts';
      const git=(...args:string[])=>run(store,args).toString().trim();
      const original='old\na\nb\nc\nd\nend\n';
      const reviewed=original.replace('old','new');
      const current=original.replace('end','other');
      function commit(text:string, parent?:string, mode='100644', extra='initial'){
        git('read-tree','--empty');
        for(const [name,body] of [[path,text],[context,extra]])if(body){
          const blob=run(store,['hash-object','-w','--stdin'],false,undefined,Buffer.from(body)).toString().trim();
          git('update-index','--add','--cacheinfo',name===path?mode:'100644',blob,name);
        }
        return git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit-tree',git('write-tree'),...parent?['-p',parent]:[],'-m','fixture');
      }
      const root=commit(scenario==='added'?'':original);
      const candidate=commit(reviewed,root);
      const base=commit(scenario==='overlap'?original.replace('old','collision'):scenario==='deleted'?'':scenario==='context'?original:current,root,
        scenario==='mode'?'100755':'100644','unrelated');
      git('push',remote,base+':refs/heads/main',candidate+':refs/heads/maxxing/landings');
      const item={candidate,goalId:'goal',contractHash:'a'.repeat(64),attemptId:'b'.repeat(32),landedAt:1700000000000};
      let checks=0,reviews=0,pushes=0,certified='';
      const host={store,folder,items:[item],tip:candidate,auditThrough:candidate,version:'1',withdrawn:[],order:[],approvals:[],historical:{},
        allowed:()=>[path],authorize:()=>{pushes++;return true},
        certified:(_:unknown,b:string,id:string)=>b===base&&id===certified,
        divergent:()=>scenario==='context',
        async check(){return assert.fail('divergent work entered exact path')},
        async review(_:unknown,b:string,repo:string,tree:string,id:string){
          checks++;
          assert.equal(run(repo,['show',tree+':'+context]).toString(),'unrelated');
          assert.equal(run(repo,['show',tree+':'+path]).toString(),scenario==='context'?reviewed:current.replace('old','new'));
          assert.equal(b,base);
          if(scenario==='checks')return 'checks' as const;
          reviews++;
          if(scenario==='denied')return 'review' as const;
          if(scenario==='stale'&&reviews===1)return 'stale' as const;
          if(scenario==='outage'&&reviews===1)throw Error('unavailable');
          certified=id;
          return true as const;
        }};
      const ledger=join(folder,'delivery-state.json');
      const row=()=>JSON.parse(readFileSync(ledger,'utf8'))[candidate+':main'];
      await visit(host,remote);
      if(scenario==='stale'){
        assert.equal(row().reason,'stale-remote');
        assert.equal(row().attempts,0);
      }
      if(scenario==='outage'){
        assert.equal(row().reason,'transient-failure');
        assert.equal(advertised(remote,'main'),base);
        const time=Date.now;
        try{Date.now=()=>time()+60000;await visit(host,remote)}finally{Date.now=time}
      }
      await visit(host,remote);
      if(['overlap','deleted','added','mode','denied','checks'].includes(scenario)){
        assert.equal(row().reason,scenario==='checks'?'checks':scenario==='denied'?'review':'conflict');
        assert.equal(advertised(remote,'main'),base);
        assert.equal(pushes,0);
        assert.equal(reviews,scenario==='denied'?1:0);
        return;
      }
      assert.equal(row().stage,'published',JSON.stringify(row()));
      assert.equal(advertised(remote,'main'),certified);
      assert.equal(git('rev-parse',certified+'^'),base);
      assert.equal(pushes,1);
      assert.equal(checks,scenario==='outage'||scenario==='stale'?2:1);
      assert.equal(reviews,checks);
    } finally {temp.remove()}
  });
}

import { reviewOnce, type Charge } from './review.ts';

test('restart after a reviewer reply, rejection, check failure or interrupted charge',async()=>{
  const binding='b'.repeat(64);
  for(const result of ['yes','no','checks','interrupt','hold','policy','stale']){
    let record:Charge|undefined, calls=0, reads=0;
    const io={
      save(value:Charge){
        record=structuredClone(value);
        if(value.raw!==undefined || value.failed)throw Error('crash');
      },
      async verify(){return result!=='checks'},
      async current(){return result!=='stale'||++reads===1},
      authorize:():true|'hold'|'policy'=>result==='hold'||result==='policy'?result:true,
      async infer(){calls++;if(result==='interrupt')throw Error('offline');return result},
      verdict:(raw:string)=>raw==='no'?undefined:{binding,accept:true,reason:'ok'}
    };
    const visit=()=>reviewOnce(binding,'prompt',record,io);
    if(result==='interrupt'){
      for(let i=0;i<3;i++)await assert.rejects(visit(),/offline/);
      assert.equal(await visit(),'evidence');
      assert.equal(calls,3);
    }else if(result==='hold'||result==='policy'){
      assert.equal(await visit(),result);
      assert.equal(calls,0);
      assert.equal(record,undefined);
    }else{
      await assert.rejects(visit(),/crash/);
      assert.deepEqual(await visit(),result==='yes'?{raw:'yes'}:result==='no'?'review':result);
      assert.equal(calls,result==='checks'?0:1);
      assert.equal(await reviewOnce(binding,'changed',record,io),'evidence');
    }
  }
});
