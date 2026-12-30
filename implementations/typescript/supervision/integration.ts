// Trusted operator only. No checkout, index or command from the operator's working copy.
import { mkdtempDisposableSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './publisher.ts';
import { mergeDeliveryEdit, type DeliveryItem } from '../src/Maxxing/native_delivery.ts';

export function ancestor(store:string, from:string, to:string) {
  if(from===to)return true;
  try { run(store,['merge-base','--is-ancestor',from,to]); return true; }
  catch(e) { if((e as {status:number}).status===1)return false; throw e; }
}

export function changes(store:string, candidate:string) {
  return run(store,['diff-tree','--no-commit-id','-r','--no-renames','--raw','--no-abbrev',candidate+'^',candidate])
    .toString().trimEnd().split('\n').map(line=>{
      const m=/^:(100644|000000) 100644 ([a-f0-9]{40}) ([a-f0-9]{40}) [AM]\t([A-Za-z0-9_.\/-]+)$/.exec(line);
      if(!m || m[4].split('/').some(p=>!p||p.startsWith('.')))throw Error('Scope');
      return {before:m[2],after:m[3],path:m[4]};
    });
}

// Only fixed regular files from a disposable bare store. Never invoke a
// repository driver, filter, hook or conflict resolution preference.
function mergeBlob(repo:string, current:string, before:string, after:string) {
  const [original,reviewed,destination]=[before,after,current].map(id=>run(repo,['cat-file','blob',id]));
  const result=mergeDeliveryEdit(original,reviewed,destination,()=>{
    for(const [name,bytes] of [['current',destination],['original',original],['reviewed',reviewed]] as const)
      writeFileSync(join(repo,name),bytes,{mode:0o600});
    try {return run(repo,['merge-file','-p','--diff3','current','original','reviewed'])}
    catch(error){
      const code=(error as {status:number}).status;
      if(code>0 && code<=127)return undefined;
      throw error;
    }
  });
  return result && run(repo,['hash-object','-w','--stdin'],false,undefined,result).toString().trim();
}

export async function integrate(store:string, item:DeliveryItem, base:string, allowed:string[],
  check:(repo:string, tree:string, commit:string)=>Promise<boolean>,
  review?:(repo:string, tree:string, commit:string)=>Promise<true|'checks'|'review'|'hold'|'policy'|'evidence'|'stale'>,
  contextChanged=false) {
  let divergent=contextChanged;
  const scratch=mkdtempDisposableSync(join(realpathSync(tmpdir()),'maxxing-integrate-'));
  try {
    const repo=scratch.path;
    run(repo,['init','--bare','--template=','--initial-branch=main','.']);
    run(repo,['fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules',store,base,item.candidate]);
    const edits=changes(repo,item.candidate);
    run(repo,['read-tree',base]);
    for(const {before,after,path} of edits) {
      if(!allowed.includes(path))return {blocked:'review'};
      const expected=before==='0'.repeat(40)?'':'100644 blob '+before+'\t'+path+'\n';
      const actual=run(repo,['ls-tree',base,'--',path]).toString();
      let blob=after;
      if(actual!==expected){
        const current=/^100644 blob ([0-9a-f]{40})\t/.exec(actual)?.[1];
        if(!review || !expected || !current)return {blocked:'conflict'};
        const merged=mergeBlob(repo,current,before,after);
        if(!merged)return {blocked:'conflict'};
        blob=merged;
        divergent=true;
      }
      run(repo,['update-index','--add','--cacheinfo','100644',blob,path]);
    }
    const tree=run(repo,['write-tree']).toString().trim();
    const clean=['diff','--no-renames','--full-index','--binary','--no-ext-diff'];
    if(!divergent && !run(repo,[...clean,base,tree]).equals(run(repo,[...clean,item.candidate+'^',item.candidate])))
      return {blocked:'review'};
    const message=['Integrate '+item.goalId,'','Reviewed-Landing: '+item.candidate,'Reviewed-Attempt: '+item.attemptId,
      'Reviewed-Contract: '+item.contractHash].join('\n');
    const integrated=run(repo,['-c','user.name=MAXXING','-c','user.email=maxxing@example.invalid',
      'commit-tree',tree,'-p',base,'-m',message],false,undefined,undefined,new Date(item.landedAt).toISOString()).toString().trim();
    if(divergent){
      if(!review)return {blocked:'review'};
      const result=await review(repo,tree,integrated);
      if(result!==true)return {blocked:result};
    } else if(!await check(repo,tree,integrated))return {blocked:'checks'};
    run(store,['fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules',repo,
      integrated+':refs/verified/'+integrated]);
    return {integrated};
  } finally {scratch.remove()}
}
