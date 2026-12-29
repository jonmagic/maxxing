import { replay, type Replay } from './replay.ts';
// Finite bridge for the existing supervised worker. The installer pins this
// operator bundle independently of both the driver and the private campaign.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { visit, atomic, type DeliveryHost } from './delivery.ts';
import { run } from './publisher.ts';
import { changes, ancestor } from './integration.ts';
import type { DeliveryItem } from '../src/Maxxing/native_delivery.ts';

const folder=realpathSync(process.cwd()), store=join(folder,'operator.git');
const json=(path:string)=>JSON.parse(readFileSync(path,'utf8'));
const policy=json('approved.json');
const {tip,fence}=JSON.parse(readFileSync(0,'utf8'));
const sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
const git=(...args:string[])=>run(store,args).toString().trim();
const driver='../supervised/driver/implementations/typescript/src/Maxxing/';
const {checkoutTargetTree}=await import(join(folder,driver,'native_target_queue.ts'));
const {runTargetGate}=await import(join(folder,driver,'native_target_gate.ts'));
const {parseJson}=await import(join(folder,driver,'native_contracts.ts'));
const settings=json('../supervised/settings.json');
const sequence=json('../supervised/sequence.json');
assert(/^[a-f0-9]{40}$/.test(tip));
assert.equal(sha(readFileSync('operator.git/config')),policy.config);
git('fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules',join(folder,'../target.git'),tip);
const ids=git('rev-list','--reverse',policy.anchor+'..'+tip).split('\n');
const history=ids.indexOf(policy.historical);
assert(history>=0 && ids.at(-1)===tip && ancestor(store,policy.anchor,tip));
const events=readFileSync('../state/events.jsonl','utf8').trim().split('\n').map(s=>JSON.parse(s));
const landed=events.filter(e=>e.kind==='goal.landed');
const reversals=new Set(events.filter(e=>e.kind==='rollback.applied').map(e=>e.commit));
const withdrawn=ids.filter((_,i)=>reversals.has(ids[i+1]));
const items=ids.filter(id=>!reversals.has(id)).map(candidate=>{
  const match=landed.filter(e=>e.commit===candidate);
  assert.equal(match.length,1);
  const {goalId,attemptId,contractHash,ts}=match[0];
  assert(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(goalId)&&/^[a-f0-9]{32}$/.test(attemptId)&&/^[a-f0-9]{64}$/.test(contractHash));
  return {candidate,goalId,attemptId,contractHash,landedAt:Date.parse(ts)};
});
assert.equal(sha(JSON.stringify(items.slice(0,history+1))),policy.identity);
const file=(item:DeliveryItem,name:string)=>join('../state/evidence',item.attemptId,name);
function profile(item:DeliveryItem){
  const entry=sequence.find((e:any)=>e.hash===item.contractHash && e.id===item.goalId);
  return entry?json('../supervised/sequence/'+item.goalId+'/settings.json'):settings;
}
// The enrolled inspector verified the whole post-anchor chain, settings,
// exact patches, verdicts, health and any required human decisions. Check
// publication-specific restrictions on each newly exposed commit as well.
let through=ids.indexOf(policy.inspected);
assert(through>=history);
for(let n=through+1;n<ids.length;n++){
  if(withdrawn.includes(ids[n]) || reversals.has(ids[n]))break;
  const item={...items.find(i=>i.candidate===ids[n])!,destination:'main'};
  const {candidate,attemptId,contractHash,goalId}=item;
  const cfg=profile(item);
  const raw=git('show','-s','--format=%an <%ae>%n%cn <%ce>%n%B',candidate);
  const who='Maxxing <maxxing@example.invalid>\n';
  const wanted=who+who+'Apply target goal '+goalId+'\n\nGoal-Id: '+goalId+'\nContract-Hash: '+contractHash+'\nAttempt-Id: '+attemptId;
  const diff=readFileSync(file(item,'candidate.diff'));
  const verdict=parseJson(readFileSync(file(item,existsSync(file(item,'review-retry.json'))?'review-retry.json':'review.json'),'utf8'));
  let edits;
  try { edits=changes(store,candidate); } catch { break; }
  if(verdict.accept!==true||!verdict.reason?.trim()||git('rev-parse',candidate+'^')!==ids[n-1]||
     !raw.startsWith(wanted)||!/^\nAmbition-Id: [a-z0-9-]+$/.test(raw.slice(wanted.length))||
     !edits.every(x=>cfg.editable.includes(x.path)&&/^implementations\/typescript\/src\/Maxxing\/native_[a-z0-9_]+\.ts$/.test(x.path))||
     !diff.equals(run(store,['diff','--binary','--full-index','--no-renames',candidate+'^',candidate]))||
     /\/Users\/|BEGIN [A-Z ]*PRIVATE KEY|github_pat_|gh[pousr]_[A-Za-z0-9]|https?:\/\/[^/\s]+@|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\x00/i.test(diff.toString()))break;
  through=n;
}
for(const group of policy.approvals) {
  assert(group.approved===true && group.verified===group.revision && ancestor(store,group.base,group.revision));
  for(const [name,hash] of Object.entries(group.proof))
    assert.equal(sha(readFileSync(join('proof',name))),hash);
  for(const [id,revision] of Object.entries(group.members)) {
    assert(ids.includes(id)&&ancestor(store,revision as string,group.revision));
  }
}
const admittedGoals=json('../state/admitted.json');
const admission=(id:string)=>admittedGoals.find((g:any)=>g.id===id);
const dependencies=Object.fromEntries(items.map(i=>[i.candidate,admission(i.goalId)?.dependsOn??[]]));
function allowed(item:DeliveryItem,base:string){
  if(ids.indexOf(item.candidate)>through || withdrawn.includes(item.candidate))return [];
  const admitted=admission(item.goalId);
  if(policy.bases[item.candidate] && policy.bases[item.candidate]!==base)return [];
  const context=admitted?.contextFiles ?? policy.context[item.candidate] ?? [];
  if(context.some((path:string)=>git('ls-tree',base,'--',path)!==git('ls-tree',item.candidate+'^','--',path)))return [];
  return profile(item).editable;
}
function authorize(branch:string){
  const name=encodeURIComponent(branch);
  function api(path:string){
    return JSON.parse(execFileSync('/opt/homebrew/bin/gh',['api','repos/jonmagic/maxxing/'+path],
      {timeout:20000,encoding:'utf8',stdio:['ignore','pipe','pipe'],
        env:{HOME:process.env.HOME,PATH:'/opt/homebrew/bin:/usr/bin:/bin',GH_NO_UPDATE_NOTIFIER:'1'}}));
  }
  const rules=api('rules/branches/'+name);
  // Classic protection is independent of repository rulesets. Never use an
  // administrator exemption to turn a protected lane into a direct push.
  try { api('branches/'+name+'/protection'); return 'policy'; }
  catch(error) {
    const reply=JSON.parse(String((error as {stdout:Buffer}).stdout));
    if(String(reply.status)!=='404'||reply.message!=='Branch not protected')throw error;
  }
  if(!Array.isArray(rules)||rules.some(r=>!['deletion','non_fast_forward'].includes(r.type)))return 'policy';
  return execFileSync('/usr/bin/python3',['-I','guard.py','check',fence],{timeout:45000,encoding:'utf8'}).trim()==='authorized' ? true : 'hold';
}
function commandsFor(item:DeliveryItem,phase:string){
  const commands=json(file(item,phase==='checks'?'gate.json':'health.json')).results.map((r:any)=>r.args);
  assert.deepEqual(commands,profile(item)[phase]);
  return [...new Map([...settings[phase],...commands].map(c=>[JSON.stringify(c),c])).values()];
}
const host:DeliveryHost={store,folder,tip,items,approvals:policy.approvals,historical:policy.pending,withdrawn,exceptions:policy.exceptions,version:sha(readFileSync('approved.json')),order:policy.order,
  certified(item,base,id){
    if(!/^[a-f0-9]{40}$/.test(id)||!existsSync(join(folder,'verified',id)))return false;
    const proof=json(join(folder,'verified',id));
    return proof.integrated===id && git('rev-list','--parents','-1',id)===id+' '+base &&
      proof.item.candidate===item.candidate && proof.item.contractHash===item.contractHash &&
      proof.item.attemptId===item.attemptId && proof.item.destination==='main' &&
      proof.phases.length===2 && proof.phases.every((p:any,i:number)=>{
        if(!p.passed || !p.count || p.phase!==['checks','health'][i])return false;
        const expected=commandsFor(item,p.phase);
        return p.count===expected.length && p.commands===sha(JSON.stringify(expected));
      }) &&
      run(store,['diff','--no-renames','--binary','--full-index',base,id]).equals(readFileSync(file(item,'candidate.diff')));
  },
  auditThrough:ids[through],authorize,allowed,dependencies,
  async check(item,repo,tree,integrated){
    const cfg=profile(item);
    const phases=[];
    for(const phase of ['checks','health']){
      const checks=commandsFor(item,phase);
      const snapshotDir=join(repo,phase),tempDir=join(repo,phase+'-tmp');
      await checkoutTargetTree(repo,tree,snapshotDir);
      mkdirSync(tempDir);
      const results=await runTargetGate({snapshotDir,tempDir,storeDir:store,stateDir:folder,
        settings:{...cfg,checks:[],health:[],[phase]:checks},timeoutMs:30000,maxOutputBytes:32768});
      const passed=results.length===checks.length && results.every((r:any)=>r.code===0&&r.termination==='exit');
      phases.push({phase,commands:sha(JSON.stringify(checks)),count:results.length,passed});
      if(!passed){atomic(join(folder,'failed',integrated),{item,integrated,phases});return false}
    }
    atomic(join(folder,'verified',integrated),{item,integrated,phases});
    return true;
  }};
// The guard verifies the original attempts and any human approvals. Replays
// also require fresh review of the exact delta against the destination.
const proof=(name:string,hash:string)=>{
  const bytes=readFileSync(join(folder,'proof',name));
  assert.equal(sha(bytes),hash);
  return bytes;
};
for(const plan of (policy.replays??[]) as Replay[]){
  const {revision,base,tree,members}=plan;
  const entry=policy.evidence[plan.id];
  const review=JSON.parse(proof(entry.review,entry.reviewHash).toString());
  assert(review.approved===true && review.revision===revision && review.base===base &&
    review.tree===tree && review.patch===plan.patch);
  assert(members.length && new Set(members).size===members.length);
  for(const c of members)assert(ids.includes(c)&&ids.indexOf(c)<=through&&!withdrawn.includes(c)&&
    !policy.exceptions?.[c]&&!host.approvals.some(g=>Object.hasOwn(g.members,c)));
  assert(plan.requires.every(c=>host.approvals.some(g=>g.revision===base&&g.members[c]===base)));
  const commands=JSON.parse(proof(entry.commands,entry.commandsHash).toString());
  const receipt=join(folder,'verified',revision);
  const charge=join(folder,'failed',revision+'.attempts');
  function certified(){
    if(!existsSync(receipt))return false;
    const record=json(receipt);
    return record.revision===revision && record.tree===tree && record.commands===entry.commandsHash &&
      record.review===entry.reviewHash && git('rev-list','--parents','-1',revision)===revision+' '+base &&
      git('rev-parse',revision+'^{tree}')===tree;
  }
  host.approvals.push({base,revision,members:Object.fromEntries(members.map(c=>[c,revision])),certified,
    async prepare(){
      if(certified())return true;
      const attempts=existsSync(charge)?json(charge).attempts:0;
      assert(Number.isSafeInteger(attempts)&&attempts>=0);
      if(attempts>=3)return 'exhausted';
      atomic(charge,{attempts:attempts+1});
      const result=await replay(store,plan,proof(entry.patch,plan.patch),async (repo,tree)=>{
        for(const phase of ['checks','health']){
          const checks=commands[phase];
          assert(checks.length>0);
          const snapshotDir=join(repo,phase),tempDir=join(repo,phase+'-tmp');
          await checkoutTargetTree(repo,tree,snapshotDir);
          mkdirSync(tempDir);
          const results=await runTargetGate({snapshotDir,tempDir,storeDir:store,stateDir:folder,
            settings:{...settings,checks:[],health:[],[phase]:checks},timeoutMs:30000,maxOutputBytes:32768});
          const bad=results.findIndex((r:any)=>r.termination!=='exit'||r.code!==0);
          if(results.length!==checks.length||bad!==-1){
            atomic(join(folder,'failed',revision),{phase,bad,count:results.length,expected:checks.length});
            return false;
          }
        }
        return true;
      });
      if(!result.approved || result.revision!==revision)return 'review';
      if(!result.verified)return 'checks';
      atomic(receipt,{revision,tree,commands:entry.commandsHash,review:entry.reviewHash});
      return true;
    }});
}
console.log(await visit(host));
