// Trusted operator only. No checkout, index or command from the operator's working copy.
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './publisher.ts';
import type { DeliveryItem } from '../src/Maxxing/native_delivery.ts';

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

// Reconstruct only the original reviewed delta. Any differing preimage, including
// a mode change, needs independent integration review. Do not cherry-pick a range.
export async function integrate(store:string, item:DeliveryItem, base:string, allowed:string[],
  check:(repo:string, tree:string, commit:string)=>Promise<boolean>) {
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
      if(run(repo,['ls-tree',base,'--',path]).toString()!==expected)return {blocked:'conflict'};
      run(repo,['update-index','--add','--cacheinfo','100644',after,path]);
    }
    const tree=run(repo,['write-tree']).toString().trim();
    const clean=['diff','--no-renames','--full-index','--binary','--no-ext-diff'];
    if(!run(repo,[...clean,base,tree]).equals(run(repo,[...clean,item.candidate+'^',item.candidate])))
      return {blocked:'review'};
    const message=['Integrate '+item.goalId,'','Reviewed-Landing: '+item.candidate,'Reviewed-Attempt: '+item.attemptId,
      'Reviewed-Contract: '+item.contractHash].join('\n');
    const integrated=run(repo,['-c','user.name=MAXXING','-c','user.email=maxxing@example.invalid',
      'commit-tree',tree,'-p',base,'-m',message],false,undefined,undefined,new Date(item.landedAt).toISOString()).toString().trim();
    if(!await check(repo,tree,integrated))return {blocked:'checks'};
    run(store,['fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules',repo,
      integrated+':refs/verified/'+integrated]);
    return {integrated};
  } finally {scratch.remove()}
}
