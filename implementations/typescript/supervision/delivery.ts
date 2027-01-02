// Called once by the enrolled worker under its existing admission and project
// lease. All paths, destinations and approvals come from the operator bundle.
import assert from 'node:assert/strict';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { reconcileDelivery, type DeliveryItem, type DeliveryRow } from '../src/Maxxing/native_delivery.ts';
import { advertised, origin, publish, run } from './publisher.ts';
import { ancestor, integrate } from './integration.ts';

export type Approval = {base:string, revision:string, members:Record<string,string>,
  prepare?:()=>Promise<true|'checks'|'review'|'exhausted'>, certified?:()=>boolean};
export type DeliveryHost = {
  store:string, folder:string, tip:string, items:Omit<DeliveryItem,'destination'>[],
  inspection?:{candidate:string,check:'change-set'|'review'|'parent'|'metadata'|'scope'|'patch-proof'|'privacy'},
  approvals:Approval[], historical:Record<string,DeliveryRow['reason']>, auditThrough:string, withdrawn:string[], order:string[], version:string,
  exceptions?:Record<string,string>, dependencies?:Record<string,string[]>,
  certified:(item:DeliveryItem,base:string,id:string)=>boolean,
  authorize:(branch:string)=>boolean|string, allowed:(item:DeliveryItem,base:string)=>string[],
  divergent?:(item:DeliveryItem,base:string)=>boolean,
  review?:(item:DeliveryItem,base:string,repo:string,tree:string,sha:string)=>Promise<true|'checks'|'review'|'hold'|'policy'|'evidence'|'stale'>,
  check:(item:DeliveryItem,source:string,temp:string,sha:string)=>Promise<boolean>,
};
const audit='maxxing/landings';
const oid=/^[a-f0-9]{40}$/;
export function atomic(path:string,value:unknown) {
  const tmp=path+'.'+randomUUID();
  const fd=openSync(tmp,'wx',0o600);
  try {writeFileSync(fd,JSON.stringify(value)+'\n'); fsyncSync(fd)} finally {closeSync(fd)}
  renameSync(tmp,path);
  const parent=openSync(dirname(path),'r');
  try {fsyncSync(parent)} finally {closeSync(parent)}
}
const key=(item:DeliveryItem)=>item.candidate+':'+item.destination;
function display(row:DeliveryRow) {
  const reason=row.stage==='blocked'&&row.reason==='approval'&&row.next==='retain-typescript-only-until-replacement-contract'
    ?'typescript-only':row.next==='await-verified-prerequisites'?'prerequisites':
    row.reason==='none'?null:row.reason==='stale-remote'?'changed':
    row.reason==='transient-failure'?(row.lastAction==='confirm'?'unconfirmed':'transient'):row.reason;
  const lastAction=row.lastAction==='save'?'observe':
    row.lastAction==='integrate'&&row.stage==='blocked'?'inspect':row.lastAction;
  return {...row,lastAction,reason};
}

export async function visit(host:DeliveryHost, remote=origin) {
  const {store,folder,tip,items,approvals}=host;
  assert(oid.test(tip) && items.length);
  const ledger=join(folder,'delivery-state.json'),report=join(folder,'delivery.json');
  const rows:Record<string,DeliveryRow & {authority?:string}>=existsSync(ledger)?JSON.parse(readFileSync(ledger,'utf8')):{};
  const ids=items.map(x=>x.candidate);
  assert.equal(new Set(ids).size,ids.length);
  const through=ids.indexOf(host.auditThrough);
  assert(through>=0);
  const now=Date.now();
  function update(row:DeliveryRow){ rows[key(row)]={...row,authority:host.version}; }
  let saved=existsSync(ledger)?JSON.stringify(rows):'';
  function commit(){
    const value=JSON.stringify(rows);
    if(value!==saved){atomic(ledger,rows);saved=value}
  }
  const all=items.flatMap(i=>[audit,'main'].map(destination=>({...i,destination})));
  for(const item of all) {
    assert(oid.test(item.candidate));
    const old=rows[key(item)];
    if(old){
      for(const [name,v] of Object.entries(item))assert.equal(old[name as keyof DeliveryItem],v);
      for(const id of [old.base,old.integrated,old.confirmed])if(id!==undefined)assert(oid.test(id));
    }
    else update({...item,stage:'private',lastAction:'save',reason:'none',attempts:0,retryAt:0,next:'integrate'});
  }
  commit();
  const ref:Record<string,string>={};
  const readAt:Record<string,number>={};
  const histories:Record<string,Set<string>>={};
  function read(branch:string) {
    const started=Date.now();
    const sha=advertised(remote,branch);
    if(ref[branch]!==sha){
      run(store,['fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules',remote,sha],remote===origin);
      histories[branch]=new Set(run(store,['rev-list',sha]).toString().trim().split('\n'));
      ref[branch]=sha;
    }
    readAt[branch]=started;
    return sha;
  }
  function project(){
    const observedAt=Math.min(readAt.main,readAt[audit]);
    const evidence=all.map(item=>{
      const row=rows[key(item)];
      if(row.stage!=='published')return display(row);
      assert(row.integrated && histories[item.destination].has(row.integrated));
      return display({...row,confirmed:ref[item.destination]});
    });
    atomic(report,{version:1,tip,observedAt,main:ref.main,audit:ref[audit],inspection:host.inspection,rows:evidence});
  }
  function mark(item:DeliveryItem,stage:DeliveryRow['stage'],reason:DeliveryRow['reason'],next:string,integrated?:string){
    update({...item,stage,reason,next,integrated,attempts:0,retryAt:0,lastAction:stage==='published'?'confirm':'observe',
      confirmed:stage==='published'?ref[item.destination]:undefined});
  }
  // Charge a transport outage once per visit, never to unscheduled goals.
  // After three failures allow only a read probe until connectivity returns.
  const outage=join(folder,'delivery-outage.json');
  const retry=existsSync(outage)?JSON.parse(readFileSync(outage,'utf8')):{attempts:0};
  if(retry.retryAt>now)return 'unavailable';
  try {read(audit);read('main')} catch {
    const attempts=Math.min(3,retry.attempts+1);
    const retryAt=now+[0,30000,60000,300000][attempts];
    atomic(outage,{attempts,retryAt});
    const previous=existsSync(report)?JSON.parse(readFileSync(report,'utf8')):{};
    atomic(report,{...previous,observedAt:0,unavailable:true,retryAt});
    return 'unavailable';
  }
  if(retry.attempts)atomic(outage,{attempts:0});
  function refresh(){
    for(const item of all){
      const {candidate,destination}=item, row=rows[key(item)];
      const group=approvals.find(g=>Object.hasOwn(g.members,candidate));
      const id=destination===audit?candidate:group?.members[candidate]??row.integrated;
      if(host.withdrawn.includes(candidate)){
        mark(item,'blocked','review','inspect-rollback');
      } else if(id && histories[destination].has(id)) {
        if(destination==='main'&&group?.prepare&&!group.certified?.()){
          mark(item,'blocked','evidence','inspect-proof'); continue;
        }
        if(destination==='main'&&!group&&(!row.base||!host.certified(item,row.base,id))){
          mark(item,'blocked','evidence','inspect-proof'); continue;
        }
        if(row.stage!=='published'||row.integrated!==id)
          update({...item,stage:'published',lastAction:'confirm',reason:'none',next:'none',attempts:0,retryAt:0,
            base:group?.base??row.base,integrated:id,confirmed:ref[destination]});
      } else if(row.stage==='published')mark(item,'blocked','evidence','inspect',id);
      else if(ids.indexOf(candidate)>through)mark(item,'blocked','review','inspect-source');
      else if(destination==='main'&&host.exceptions?.[candidate])
        mark(item,'blocked','approval',host.exceptions[candidate]);
      else if(destination==='main'&&!group&&host.historical[candidate])
        mark(item,'blocked',host.historical[candidate],'review-divergent-integration');
      else if(row.stage==='blocked' && row.authority!==host.version)
        mark(item,'awaiting-integration','none','integrate');
      else if(row.stage==='private')mark(item,'awaiting-integration','none','integrate');
    }
    // A prerequisite is met only by a confirmed integration on this destination.
    const main=all.filter(i=>i.destination==='main');
    const delivered=new Set(main.filter(i=>rows[key(i)].stage==='published').map(i=>i.goalId));
    for(const item of main) {
      const row=rows[key(item)];
      if(row.stage==='published'||(row.stage==='blocked'&&row.next!=='await-verified-prerequisites'))continue;
      if(approvals.some(g=>Object.hasOwn(g.members,item.candidate)))continue;
      if(host.dependencies?.[item.candidate]?.some(goal=>!delivered.has(goal)))
        mark(item,'blocked','review','await-verified-prerequisites');
      else if(row.next==='await-verified-prerequisites')mark(item,'awaiting-integration','none','integrate');
    }
    for(const group of approvals) {
      const leader=main.find(i=>group.members[i.candidate]===group.revision);
      assert(leader);
      const disposition=rows[key(leader)];
      for(const item of main) {
        if(!Object.hasOwn(group.members,item.candidate)||item===leader||rows[key(item)].stage==='published')continue;
        if(disposition.stage==='blocked')mark(item,'blocked',disposition.reason,disposition.next);
        else if(group.prepare)update({...item,stage:disposition.stage,lastAction:disposition.lastAction,
          reason:disposition.reason,next:disposition.next,attempts:disposition.attempts,retryAt:disposition.retryAt,
          base:disposition.base,integrated:disposition.integrated});
        else if(rows[key(item)].stage==='blocked')mark(item,'awaiting-integration','none','await-group');
      }
    }
    commit(); project();
  }
  refresh();
  for(const branch of [audit,'main']){
    const pending=all.filter(i=>i.destination===branch && rows[key(i)].stage!=='published');
    const rank=(i:DeliveryItem)=>host.order.includes(i.candidate)?host.order.indexOf(i.candidate):host.order.length;
    const next=pending.sort((a,b)=>rank(a)-rank(b)).find(i=>
      (branch==='main'||i.candidate===host.auditThrough) &&
      (branch!== 'main'||approvals.every(g=>!Object.hasOwn(g.members,i.candidate) || items.find(x=>g.members[x.candidate]===g.revision)?.candidate===i.candidate)) &&
      (rows[key(i)].stage!=='blocked'||rows[key(i)].reason==='hold'));
    if(!next)continue;
    const prior=rows[key(next)];
    const group=branch==='main'&&approvals.find(g=>Object.hasOwn(g.members,next.candidate));
    const pin=branch===audit?next.candidate:group?group.revision:undefined;
    // Only an independently verified, immutable integration may cover more than one landing.
    if(group && group.base!==ref.main){
      if(approvals.some(g=>g.revision===group.base&&!histories.main.has(g.revision)))continue;
      mark(next,'blocked','review','review-changed-destination');continue;
    }
    if(prior.integrated && (pin ? prior.integrated!==pin : !prior.base || !host.certified(next,prior.base,prior.integrated))){
      mark(next,'blocked','evidence','inspect-proof');continue;
    }
    let stale=false;
    await reconcileDelivery(next,prior.reason==='hold'?{...prior,stage:'awaiting-publication',reason:'none'}:prior,{
      save:async row=>{
        update(stale?{...next,stage:'awaiting-integration',lastAction:'observe',reason:'stale-remote',
          next:'reintegrate',attempts:0,retryAt:0}:row);
        commit();
      },
      remote:async()=>read(branch),
      contains:async(sha,id)=>ancestor(store,id,sha),
      integrate:async base=>{
        if(pin) {
          if(group && base!==group.base)return {blocked:'review'};
          if(group?.prepare){
            const result=await group.prepare();
            if(result!==true)return {blocked:result==='exhausted'?'evidence':result};
            if(!group.certified?.())return {blocked:'evidence'};
          }
          if(!ancestor(store,base,pin))return {blocked:'review'};
          return {integrated:pin};
        }
        const result=await integrate(store,next,base,host.allowed(next,base),(repo,tree,sha)=>host.check(next,repo,tree,sha),
          host.review && ((repo,tree,sha)=>host.review!(next,base,repo,tree,sha)),host.divergent?.(next,base));
        stale=result.blocked==='stale';
        return result;
      },
      push:async(base,id)=>{
        if(group?.prepare&&!group.certified?.())return {blocked:'evidence'};
        if(pin ? pin!==id || (group && group.base!==base) :
          !host.allowed(next,base).length || !host.certified(next,base,id))return {blocked:'evidence'};
        return publish(store,branch,base,id,()=>host.authorize(branch),remote);
      },
    },now);

  }
  refresh();
  return 'observed';
}
