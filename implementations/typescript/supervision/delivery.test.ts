import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeJsonAtomic } from '../src/Maxxing/native_operator_state.ts';
import { runTargetLoop } from '../src/Maxxing/native_target_loop.ts';
import { reconcileDelivery, type DeliveryRow } from '../src/Maxxing/native_delivery.ts';
import { validateDeliveryFixture } from '../src/Maxxing/native_delivery_check.ts';
import { checkoutTargetTree } from '../src/Maxxing/native_target_queue.ts';
import { mkdirSync } from 'node:fs';
import { runTargetGate } from '../src/Maxxing/native_target_gate.ts';
import { integrate, ancestor } from './integration.ts';
import { advertised, publish } from './publisher.ts';
import { eligible, investigate, observed } from './investigation.ts';
import { parseJson } from '../src/Maxxing/native_contracts.ts';

test('bounded retry, changed refs, approval, checks and confirmation', validateDeliveryFixture);

test('two verified private landings recover on quiet visits through the trusted transport', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'maxxing-delivery-'));
  const repo = join(root, 'checkout');
  const entry = join(import.meta.dirname,'../src/Maxxing/main.ts');
  const env = {
    HOME: root, PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Maxxing Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Maxxing Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const command = { cwd: root, encoding: 'utf8' as const, env, timeout: 10_000, killSignal: 'SIGKILL' as const };
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], command).trim();
  const cli = (...args: string[]) => execFileSync(process.execPath, ['--no-addons', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', entry, ...args], command).trim();

  try {
    git('init','-q','--template=','--initial-branch=main',repo);
    // Rehearse a separate target with an outcome but no prewritten goals.
    const target = join(root, 'units.git');
    const privateState = join(root, 'units-state');
    const manifest = join(root, 'units.json');
    const rules = join(root, 'units-settings.json');
    const local = (...args: string[]) => git(`--git-dir=${target}`, ...args);
    writeFileSync(join(repo, 'units.js'), 'module.exports = n => n;\n');
    writeFileSync(join(repo, 'usage.txt'), 'Temperature\n');
    git('-C', repo, 'add', '--', 'units.js', 'usage.txt');
    git('-C', repo, 'commit', '-qm', 'Temperature fixture');
    git('init', '-q', '--bare', '--template=', '--initial-branch=main', target);
    local('fetch', '-q', '--no-tags', '--no-write-fetch-head', repo, 'main:main');
    const initial = local('rev-parse', 'main');
    writeJsonAtomic(join(root, 'maxxing.json'), { hills: 'units-hills.md' });
    writeFileSync(join(root, 'units-hills.md'), '# Hills\n\n## unit-conversion\n\nConvert temperatures.\n\n## Other notes\n');
    writeJsonAtomic(manifest, {
      objective: 'Convert Celsius to Fahrenheit and document the output unit.', goals: [], openAiCallsPerDay: 0,
      openAiBuilder: { provider: 'openai', model: 'unused', effort: 'low' },
      copilotBuilder: { provider: 'copilot', model: 'builder', effort: 'low' },
      copilotReviewer: { provider: 'copilot', model: 'judge', effort: 'low' },
    });
    const conversionCheck = ['node', '-e', "const f=require('./units.js');if(f(0)!==32||f(100)!==212)process.exit(1)"];
    const syntaxCheck = ['node', '--check', 'units.js'];
    writeJsonAtomic(rules, {
      branch: 'main', landing: 'local', editable: ['units.js', 'usage.txt'], protected: [],
      checks: [conversionCheck], health: [syntaxCheck],
    });
    const steps = [
      { id: 'conversion', title: 'Convert Celsius to Fahrenheit', path: 'units.js', old: 'n => n', value: 'n => n * 9 / 5 + 32' },
      { id: 'unit-label', title: 'Label Fahrenheit output', path: 'usage.txt', old: 'Temperature', value: 'Temperature (Fahrenheit)' },
    ];
    let built = 0, reviewed = 0;
    const result = await runTargetLoop(target, privateState, manifest, rules, undefined, async (route, prompt) => {
      if (prompt.startsWith('{')) {
        assert.match(prompt, /units\.js/);
        assert.match(prompt, /usage\.txt/);
        assert.deepEqual(JSON.parse(prompt).hillIds, ['unit-conversion']);
        return JSON.stringify({ goals: steps.map(({ id, title, path }, i) => ({
          id, title, acceptance: title, nonGoals: ['No other features'], whyNow: 'Meet the requested outcome',
          ...(i === 0 && { hill: 'unit-conversion' }),
          dependsOn: i ? ['conversion'] : [], editableFiles: [path], contextFiles: [], checks: [],
        })) });
      }
      if (route.model === 'builder') {
        const { id, path, old, value } = steps[built++];
        assert.ok(prompt.includes(id));
        return JSON.stringify({ edits: [{ path, old, new: value }] });
      }
      assert.equal(route.model, 'judge');
      assert.ok(JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)).diff.includes(steps[reviewed++].value));
      return '{"accept":true,"reason":"Matches the expected change."}';
    });
    assert.deepEqual([result, built, reviewed], [0, 2, 2]);
    const head = local('rev-parse', 'main');
    const packet = JSON.parse(cli('prepare-review', target, privateState, manifest, rules, initial, head));
    assert.deepEqual(packet.commits.map((c: { goalId: string }) => c.goalId), ['conversion', 'unit-label']);
    assert.deepEqual(packet.commits.map((c: { ambitionId: string }) => c.ambitionId), ['unit-conversion', 'unassigned']);

    const remote=join(root,'origin.git');
    git('init','-q','--bare','--template=','--initial-branch=main',remote);
    git('--git-dir='+remote,'fetch','-q','--no-tags','--no-write-fetch-head',repo,'main:main');
    // This is the red case. The finite engine can revisit successfully
    // forever while the actual destination stays at its initial revision.
    for(let i=0;i<3;i++) {
      assert.equal(await runTargetLoop(target,privateState,manifest,rules,undefined,async()=>{throw Error('unexpected inference')}),0);
      assert.equal(advertised(remote,'main'),initial);
    }
    assert.equal(existsSync(join(privateState,'delivery.json')),false);
    writeFileSync(join(repo,'usage.txt'),'overlapping local edit');
    writeFileSync(join(repo,'personal.txt'),'unrelated local edit');
    const store = join(root,'published.git');
    git('init','-q','--bare','--template=','--initial-branch=main',store);
    git('--git-dir='+store,'fetch','-q','--no-tags','--no-write-fetch-head',target,'main:main');
    // Keep the mission and verification receipts fixed. A verified prefix
    // ends at the import, with both later landings behind its boundary.
    git('--git-dir='+remote,'fetch','-q','--no-tags',repo,'main:refs/heads/maxxing/landings');
    const folder=join(root,'observations');
    mkdirSync(folder);
    const items=[{candidate:initial,goalId:'seed',attemptId:'0'.repeat(32),contractHash:'0'.repeat(64),landedAt:1},
      ...packet.commits.map(({commit,goalId,attemptId,contractHash},i)=>({candidate:commit,goalId,attemptId,contractHash,landedAt:i+2}))];
    const forbidden=():never=>{throw Error('observation reached publication')};
    const host:DeliveryHost={folder,store,items,tip:head,auditThrough:initial,version:'1'.repeat(64),
      inspection:{candidate:items[1].candidate,check:'scope'},
      approvals:[{base:initial,revision:initial,members:{[initial]:initial}}],historical:{},withdrawn:[],order:[],
      authorize:forbidden,allowed:forbidden,certified:forbidden,check:forbidden};
    await visit(host,remote);
    const report=JSON.parse(readFileSync(join(folder,'delivery.json'),'utf8'));
    assert.equal(report.rows.filter(r=>r.next==='inspect-source').length,4);
    const passPath=join(privateState,'planner.json');
    const spent={...JSON.parse(readFileSync(passPath,'utf8')),landingTip:head,emptyPasses:3,finishedAt:1};
    writeJsonAtomic(passPath,spent);
    let calls=0;
    assert.equal(await runTargetLoop(target,privateState,manifest,rules,undefined,async()=>{calls++;return '{"goals":[],"reason":"idle"}'}),0);
    assert.equal(calls,0);
    assert.deepEqual(JSON.parse(readFileSync(passPath,'utf8')),spent);
    const current=()=>observed(report,head,Date.now(),items);
    const selected=eligible(current(),[],spent.finishedAt,Date.now())!;
    assert.equal(current()!.affected,2);
    let charged=false, saved=false;
    assert.equal(await investigate(selected,{current,parse:parseJson,
      charge(){charged=true;},
      async infer(prompt){
        assert(charged);
        calls++;
        const {evidence}=JSON.parse(prompt);
        assert.equal(evidence.goalId,items[1].goalId);
        assert.deepEqual(evidence.followers,[items[2].goalId]);
        return JSON.stringify({kind:'proposal',key:evidence.key,why:evidence.check,next:'Inspect the scope receipt',wake:'Reviewed correction'});
      },
      save(result){assert.equal(result.why,'scope');saved=true;},
    }),'proposal');
    assert(saved);
    assert.equal(calls,1);
    assert.deepEqual(JSON.parse(readFileSync(passPath,'utf8')),spent);
    assert.equal(advertised(remote,'maxxing/landings'),initial);
    assert.equal(advertised(remote,'main'),initial);
    let pushes=0, checks=0, saves=0;
    for(const {commit:candidate,goalId,attemptId,contractHash,files} of packet.commits) {
      const item={candidate,goalId,attemptId,contractHash,destination:'main',landedAt:1};
      const path=join(privateState,candidate+'.json');
      const prior=():DeliveryRow|undefined=>existsSync(path)?JSON.parse(readFileSync(path,'utf8')):undefined;
      let crash='private';
      const io={
        async save(row:DeliveryRow) {
          if(crash==='published' && row.stage==='published')throw Error('lost confirmation');
          writeJsonAtomic(path,row); saves++;
          if(crash==='private' && row.stage==='private')throw Error('restart');
        },
        async remote(){return advertised(remote,'main')},
        async contains(tip:string,id:string){return ancestor(store,id,tip)},
        async integrate(base:string){
          return integrate(store,item,base,files,async (repo,tree)=>{
            const snapshotDir=join(repo,'snapshot'),tempDir=join(repo,'temp');
            await checkoutTargetTree(repo,tree,snapshotDir);mkdirSync(tempDir);
            checks++;
            const results=await runTargetGate({settings:JSON.parse(readFileSync(rules,'utf8')),snapshotDir,tempDir,
              stateDir:privateState,storeDir:store,timeoutMs:30000,maxOutputBytes:1024});
            return results.length===2 && results.every(r=>r.code===0 && r.termination==='exit');
          });
        },
        async push(base:string,sha:string){pushes++;return publish(store,'main',base,sha,()=>true,remote)},
      };
      const visit=()=>reconcileDelivery(item,prior(),io,Date.now());
      await assert.rejects(visit(),/restart/);
      assert.equal(prior()?.stage,'private');
      crash='published';
      await assert.rejects(visit(),/lost confirmation/);
      assert.equal(prior()?.stage,'awaiting-publication');
      crash='';
      assert.equal((await visit()).stage,'published');
      const count=saves;
      await visit();
      assert.equal(saves,count);
      const actual=advertised(remote,'main');
      assert.equal(actual,prior()?.integrated);
      assert.equal(git('--git-dir='+remote,'rev-parse',actual+':'+files[0]),local('rev-parse',candidate+':'+files[0]));
      assert.deepEqual(await integrate(store,item,actual,files,async()=>true),{blocked:'conflict'});
    }
    assert.deepEqual([pushes,checks],[2,2]);
    assert.equal(git('--git-dir='+remote,'rev-list','--count',initial+'..main'),'2');
    assert.equal(readFileSync(join(repo,'usage.txt'),'utf8'),'overlapping local edit');
    assert.equal(readFileSync(join(repo,'personal.txt'),'utf8'),'unrelated local edit');
  } finally {rmSync(root,{recursive:true,force:true})}
});

import { visit, type DeliveryHost } from './delivery.ts';
import { run } from './publisher.ts';
import { renameSync } from 'node:fs';

test('supervised visits reconcile separate branches, out-of-order work, outages and changed approvals', async () => {
  const folder=mkdtempSync(join(realpathSync(tmpdir()),'maxxing-visit-'));
  try {
    const store=join(folder,'operator.git'), remote=join(folder,'remote.git');
    const git=(...args:string[])=>run(folder,args).toString().trim();
    const local=(...args:string[])=>git('--git-dir='+store,...args);
    git('init','--bare','--template=','--initial-branch=main',store);
    git('init','--bare','--template=','--initial-branch=main',remote);
    const commit=(path:string,base?:string)=>{
      const blob=run(store,['hash-object','-w','--stdin'],false,undefined,Buffer.from(path)).toString().trim();
      local('update-index','--add','--cacheinfo','100644',blob,path);
      return local('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit-tree',local('write-tree'),
        ...base?['-p',base]:[],'-m',path);
    };
    const initial=commit('initial'), one=commit('one',initial), two=commit('two',one);
    const upstream=(...args:string[])=>git('--git-dir='+remote,...args);
    upstream('fetch','-q','--no-tags',store,initial+':refs/heads/main',initial+':refs/heads/maxxing/landings');
    const items=[one,two].map((candidate,i)=>({candidate,landedAt:i+1,attemptId:'a'.repeat(32),
      contractHash:'b'.repeat(64),goalId:i?'two':'one'}));
    const proofs=new Set<string>();
    let accepting=false,mayPublish=true;
    const host:DeliveryHost={folder,store,items,tip:two,auditThrough:two,approvals:[],order:[],version:'initial',
      historical:{},withdrawn:[],authorize:()=>mayPublish,allowed:()=>['one','two'],
      certified:(_item,_base,sha)=>proofs.has(sha),
      check:async(_item,_repo,_tree,sha)=>{if(accepting)proofs.add(sha);return accepting}};
    const read=(name='delivery')=>JSON.parse(readFileSync(join(folder,name+'.json'),'utf8'));
    const row=(candidate:string)=>read().rows.find((r:DeliveryRow)=>r.candidate===candidate&&r.destination==='main');
    const tick=()=>visit(host,remote);
    renameSync(remote,remote+'.offline');
    assert.equal(await tick(),'unavailable');
    assert.equal(read('delivery-outage').attempts,1);
    assert(Object.values(read('delivery-state')).every((r:any)=>r.attempts===0));
    renameSync(remote+'.offline',remote);
    // Advance only the disposable retry clock.
    writeJsonAtomic(join(folder,'delivery-outage.json'),{attempts:1,retryAt:1});
    await tick();
    assert.equal(advertised(remote,'maxxing/landings'),two);
    assert.equal(advertised(remote,'main'),initial);
    assert.equal(row(one).reason,'checks');
    assert.equal(row(two).stage,'awaiting-integration');
    host.dependencies={[two]:['one']};
    await tick();
    assert.equal(row(two).reason,'prerequisites');
    assert.equal(advertised(remote,'main'),initial);
    host.dependencies={};
    accepting=true;mayPublish=false;
    await tick();
    assert.equal(row(two).reason,'hold');
    assert.equal(advertised(remote,'main'),initial);
    mayPublish=true;
    await tick();
    assert.equal(row(two).stage,'published');
    assert.equal(row(one).stage,'blocked');
    const current=advertised(remote,'main');
    assert.equal(current,row(two).integrated);
    assert.notEqual(current,two);
    assert.equal(upstream('ls-tree','--name-only','main','one'),'');
    // An updated approval makes the older landing eligible against the new base.
    host.version='updated';
    await tick();
    const confirmed=advertised(remote,'main');
    assert.equal(row(one).stage,'published');
    assert.equal(row(two).confirmed,confirmed);
    assert.equal(upstream('rev-list','--count',initial+'..main'),'2');
    assert.equal(upstream('ls-tree','--name-only','main'),'initial\none\ntwo');
    await tick();
    assert.equal(advertised(remote,'main'),confirmed);
    assert.equal(proofs.size,2);
  } finally {rmSync(folder,{recursive:true,force:true})}
});
