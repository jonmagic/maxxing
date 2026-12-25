// Report the same rolling window across projects. Missing records never imply autonomy.
import { join } from 'node:path';
import { readBounded } from './status.ts';

type Row = { ts:string; kind:string; goalId?:string; attemptId?:string; contractHash?:string; commit?:string;
  outcome?:string; provenance?:{plannerPass?:string;identity?:string;proposalId?:string;disposition?:string};
  code?:number; launch?:string; base?:string; plannerPass?:string;
  inference?:{reason?:string}; commits?:string[]; actor?:string; at?:string; event?:string; project?:string; mode?:string };
const sha = (x:unknown) => typeof x==='string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x);
const valid = (x:unknown) => typeof x==='string' && /^[a-f0-9]{64}$/.test(x);
const id = (x:unknown) => typeof x==='string' && /^[a-zA-Z0-9._-]{1,128}$/.test(x);
async function rows(path:string, optional=false):Promise<Row[]> {
  const data=await readBounded(path,8*1024*1024,optional);
  if (!data) return [];
  if (!data.endsWith('\n')) throw new Error('Incomplete journal');
  return data.trimEnd().split('\n').map(line=>JSON.parse(line));
}

// Discovery writes a separate receipt before returning. A later operator
// reconciliation is useful evidence but cannot establish an unattended run.
function workerReceipts(work: Row[], now: number) {
  const receipts = new Map<string,{start:number; end:number}>();
  let launch: Row | undefined, batch: Row | undefined;
  for (const row of work) {
    if (row.event==='launch') {
      launch=row.actor==='maxxing' ? row : undefined;
      batch=undefined;
    } else if (row.event==='verified-batch') {
      if (batch || row.actor && row.actor!=='maxxing') launch=undefined;
      batch=row;
    } else if (row.event==='return') {
      const from=launch;
      launch=undefined;
      if (!from || row.actor!=='maxxing' || from.mode!==row.mode || from.launch!==row.launch ||
          (row.code!==0 && row.code!==1)) continue;
      const proof=row.mode==='autonomous' && !batch ? row : row.mode==='discovery' ? batch : undefined;
      if (!proof || proof.code!==row.code || !Array.isArray(proof.commits)) continue;
      const start=Date.parse(from.at!), end=Date.parse(proof.at!), returned=Date.parse(row.at!);
      if (!(start<=end && end<=returned && returned<=now)) continue;
      for (const commit of proof.commits) if (sha(commit)) receipts.set(commit,{start,end});
    } else if (row.actor==='operator' || row.actor==='t3') launch=undefined;
  }
  return receipts;
}

function verifiedAttempt(events:Row[], landed:number) {
  let previous=-Infinity;
  const steps=[];
  for (const e of events) {
    const time=Date.parse(e.ts);
    if (time<previous || time>landed) return false;
    previous=time;
    if (e.kind==='inference.usage') {
      const reason=e.inference?.reason;
      if (reason==='independent-review') {
        if (steps.at(-1)!=='review') steps.push('review');
      } else if (/^(?:(first-attempt|retry)-(copilot-route|claude-route|openai-reservation)|fallback-after-(cooldown|outage|inference-failure|rejected-reply))$/.test(reason ?? '')) {
        steps.push('build');
      } else return false;
    } else steps.push(e.kind==='attempt.started' ? 'start' : e.kind+'/'+e.outcome);
  }
  return steps.join(',')==='start,build,check.finished/passed,review,review.finished/approved,health.finished/passed,attempt.succeeded/succeeded';
}

export async function ownership(root:string, project:string, now:number) {
  try {
    const [events,dispatch,records] = await Promise.all([
      rows(join(root,project,'state/events.jsonl')), rows(join(root,'dispatch/journal.jsonl'),true),
      rows(join(root,project,'ownership.jsonl'),true),
    ]);
    const recent = (t:number)=> t<=now && t>now-86400000;
    const work = dispatch.filter(e=>e.project===project);
    const managedCommits=workerReceipts(work,now);
    const since=new Map<string,number>();
    const origin=new Map<string,'planned'|'supplied'>();
    const interventions=new Map<string,number>();
    // A human-directed search can yield several goals. Attribute the whole
    // batch at admission, including siblings that land after the tip changes.
    const directed=new Set<string>();
    const assistedPasses=new Set<string>();
    const guidedTips=new Map<string,number>();
    let tip:string|undefined;
    for (const row of work) {
      if (row.actor!=='operator' || row.event!=='planning-intervention' || !sha(row.base) || !(Date.parse(row.at!)<=now)) continue;
      if (id(row.plannerPass)) assistedPasses.add(row.plannerPass!);
      else guidedTips.set(row.base!, Math.min(guidedTips.get(row.base!)??Infinity, Date.parse(row.at!)));
    }
    const phases=new Map<string,Row[]>();
    const landed=new Set<string>();
    const tally = {landed:0,planned:0,supplied:0,unknown:0,unassisted:0,verified:0,actions:0,
      launches:work.filter(e=>e.event==='launch' && recent(Date.parse(e.at!))).length,
      reported:records.length>0, t3Commits:0, t3Integrations:0, last:null as null | {origin:string; verified:boolean; assisted:boolean}};
    const reported=new Set<string>();
    for(const r of records) {
      if(r.actor!=='t3' || !recent(Date.parse(r.ts)) || !sha(r.commit) || reported.has(r.commit!)) continue;
      if(r.kind==='implementation') tally.t3Commits++;
      else if(r.kind==='integration') tally.t3Integrations++;
      else continue;
      reported.add(r.commit!);
    }
    for(const e of events) {
      const at=Date.parse(e.ts);
      if(!Number.isFinite(at)) throw new Error('Invalid timestamp');
      if (e.kind==='goal.landed' && e.outcome==='landed' && sha(e.commit)) tip=e.commit;
      if(e.kind==='action.applied') {
        if(recent(at)) tally.actions++;
        interventions.set(e.goalId ?? '*',at);
      }
      const key=e.goalId+'/'+e.contractHash;
      const attempt=key+'/'+e.attemptId;
      if(id(e.goalId) && valid(e.contractHash)) {
        if(e.kind==='goal.queued') { origin.set(key,'supplied'); since.set(key,at); }
        if(e.kind==='proposal.admitted' && e.outcome==='admitted' && e.provenance?.disposition==='admitted' && id(e.provenance.plannerPass) &&
          e.provenance.identity===e.contractHash && e.provenance.proposalId===e.goalId) {
          origin.set(key,'planned'); since.set(key,at);
          if ((tip && (guidedTips.get(tip)??Infinity)<=at) || assistedPasses.has(e.provenance.plannerPass!)) directed.add(key);
        }
        if(id(e.attemptId) && ['attempt.started','attempt.succeeded','attempt.failed','inference.usage','check.finished','review.finished','health.finished'].includes(e.kind)) {
          const list=phases.get(attempt) ?? [];
          list.push(e);
          phases.set(attempt,list);
        }
      }
      if(e.kind!=='goal.landed' || e.outcome!=='landed' || !recent(at) || !sha(e.commit) || landed.has(e.commit!)) continue;
      landed.add(e.commit!);
      const source=origin.get(key) ?? 'unknown';
      const steps=phases.get(attempt) ?? [];
      const verified=verifiedAttempt(steps,at);
      const action=directed.has(key) || Math.max(interventions.get(e.goalId!) ?? 0,interventions.get('*') ?? 0) >= (since.get(key) ?? at);
      const receipt=managedCommits.get(e.commit!);
      const started=Date.parse(steps[0]?.ts);
      const managed=receipt && receipt.start<=started && (since.get(key) ?? Infinity)<=started && at<=receipt.end;
      tally.landed++;
      tally[source]++;
      if(verified) tally.verified++;
      if(verified && managed && source==='planned' && !action) tally.unassisted++;
      tally.last={origin:source,verified,assisted:!!action};
    }
    return tally;
  } catch { return null; }
}
