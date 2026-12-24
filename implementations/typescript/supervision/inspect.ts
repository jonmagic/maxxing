// Read-only bridge for an enrolled local worker. Run from a trusted project root.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { classify, decide } from './policy.ts';

function bytes(file: string) {
  const s = lstatSync(file);
  assert(s.isFile() && s.nlink === 1 && s.size <= 16*1024*1024 && realpathSync.native(file) === resolve(file));
  return readFileSync(file);
}
const json = (file:string) => JSON.parse(bytes(file).toString());
const exists = (file:string) => !!lstatSync(file, {throwIfNoEntry:false});
const git = (...args:string[]) => execFileSync('/usr/bin/git', ['--no-replace-objects','--git-dir=target.git',...args], {
  env:{ PATH:'/usr/bin:/bin', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null', GIT_OPTIONAL_LOCKS:'0' },
  timeout:5000, maxBuffer:4*1024*1024, stdio:['ignore','pipe','ignore'],
});
const hash = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const oid = /^[a-f0-9]{40}$/;
const name = /^[a-z0-9][a-z0-9-]{0,127}$/;
type Row = { kind:string; goalId:string; attemptId:string; contractHash:string; commit:string; ts:string;
  category?:string; retryAt?:number; outcome?:string; provenance?:{plannerPass?:string;identity?:string;proposalId?:string} };

function inspect() {
  const {status, last, inputs, previous, now} = JSON.parse(readFileSync(0,'utf8'));
  const {anchor, transition} = json('supervised/policy.json');
  const settings = json('supervised/settings.json');
  const tip = status.git.tip;
  assert(oid.test(anchor) && oid.test(tip) && tip !== anchor);
  assert.equal(git('rev-parse','--verify','refs/heads/main').toString().trim(),tip);
  const journal = bytes('state/events.jsonl').toString();
  assert(journal.endsWith('\n'));
  const events:Row[] = journal.trimEnd().split('\n').map(line=>JSON.parse(line));
  const contracts = new Map([[transition.hash,transition]]);
  const admitted = exists('state/admitted.json') ? json('state/admitted.json') : [];
  assert(Array.isArray(admitted));
  for (const goal of admitted) {
    const {id,ambitionId,title,body,editableFiles,contextFiles,checks} = goal;
    const identity = hash({id,ambitionId,title,body,editableFiles,contextFiles,checks});
    assert(name.test(id) && !contracts.has(identity));
    assert(events.some(e=>e.kind==='proposal.admitted' && e.goalId===id && e.contractHash===identity &&
      e.provenance?.identity===identity && e.provenance.proposalId===id && e.provenance.plannerPass));
    assert(editableFiles.length && editableFiles.every((p:string)=>settings.editable.includes(p)));
    contracts.set(identity,{id,editableFiles});
  }
  // Verify the entire first-parent extension, including intermediate commits in a multi-goal launch.
  const chain = git('rev-list','--reverse','--first-parent',anchor+'..'+tip).toString().trim().split('\n');
  let parent=anchor;
  for(const commit of chain) {
    assert(oid.test(commit));
    const [parents,...lines] = git('show','-s','--format=%P%n%B',commit).toString().split('\n');
    assert.equal(parents,parent);
    const landed = events.filter(e=>e.kind==='goal.landed' && e.commit===commit);
    assert.equal(landed.length,1);
    const {goalId,contractHash,attemptId} = landed[0];
    const contract=contracts.get(contractHash);
    assert(contract && contract.id===goalId && /^[a-f0-9]{32}$/.test(attemptId));
    assert.equal(parent===anchor,contractHash===transition.hash);
    for (const [key,value] of [['Goal-Id',goalId],['Contract-Hash',contractHash],['Attempt-Id',attemptId]]) {
      assert.deepEqual(lines.filter(line=>line.startsWith(key+':')), [key+': '+value]);
    }
    const files = git('diff','--name-only','--no-renames','-z',parent,commit).toString().split('\0').filter(Boolean);
    assert(files.length && files.every(path=>contract.editableFiles.includes(path)));
    const root = 'state/evidence/'+attemptId+'/';
    assert(bytes(root+'candidate.diff').equals(git('diff','--full-index','--binary','--no-ext-diff',parent,commit)));
    const attempt = events.filter(e=>e.goalId===goalId && e.contractHash===contractHash && e.attemptId===attemptId);
    const phases = attempt.filter(e=>['check.finished','review.finished','health.finished','goal.landed'].includes(e.kind));
    assert.deepEqual(phases.map(e=>[e.kind,e.outcome]),[['check.finished','passed'],['review.finished','approved'],
      ['health.finished','passed'],['goal.landed','landed']]);
    assert.equal(json(root+'review.json').accept,true);
    for (const [file,key] of [['gate','checks'],['health','health']]) {
      const results=json(root+file+'.json').results;
      assert(results.length && results.every((r:{passed:boolean;exitCode:number;termination:string})=>
        r.passed===true && r.exitCode===0 && r.termination==='exit'));
      assert.deepEqual(results.map((r:{args:string[]})=>r.args),settings[key]);
    }
    parent=commit;
  }
  const pass = exists('state/planner.json') ? json('state/planner.json') : null;
  const g=status.goals;
  const recent=previous.filter((run:{at:string;state:string})=>run.state!=='cooling' && Date.parse(run.at)>Date.parse(events.find(e=>e.commit===chain[0] && e.kind==='goal.landed')!.ts));
  let failures=0, budgetUntil=0;
  for(const run of recent.toReversed()) {
    const lease=events.filter(e=>Date.parse(e.ts)>=Date.parse(run.at) && Date.parse(e.ts)<=Date.parse(run.finished));
    const result=classify(lease);
    if(result==='unknown' || run.code===124) return {decision:'inspect-interruption'};
    if(result==='budget') {
      if(run===recent.at(-1)) {
        const deadlines=lease.filter(e=>e.kind==='goal.deferred').map(e=>e.retryAt)
          .filter((t): t is number=>typeof t==='number' && Number.isSafeInteger(t) && t>0 && t<=Date.parse(run.finished)+86400000);
        budgetUntil=deadlines.length ? Math.min(...deadlines) : Date.parse(run.finished)+600000;
      }
      if(lease.some(e=>e.kind==='goal.landed')) break;
      continue;
    }
    if(result!=='failure') break;
    failures++;
  }
  const decision = decide({
    held:status.engine.paused || status.engine.draining, active:!!status.active, approval:g.awaitingApproval>0,
    invalid:!!(status.warnings.length || g.invalid), unchanged:true, verified:true,
    interrupted:last.state==='claimed' && !inputs.recheck,
    backoff:status.providers.some((p:{backingOff:boolean})=>p.backingOff),
    ready:g.ready, blocked:g.blocked, escalated:g.escalated+g.parked, pending:g.needsHuman-g.escalated-g.awaitingApproval,
    lastPass:pass?.emptyPasses===0 && pass.landingTip!==tip ? 0 : pass?.finishedAt ?? 0, emptyPasses:pass?.landingTip===tip ? pass.emptyPasses : 0,
    failures, budgetUntil, lastLaunch:recent.length ? Date.parse(recent.at(-1).at) : 0,
  },now);
  const key=hash([inputs.pin, tip, inputs.state, decision]);
  return {decision,key};
}

try { console.log(JSON.stringify(inspect())); }
catch { console.log(JSON.stringify({decision:'inspect-evidence'})); }
