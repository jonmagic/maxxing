// The enrolled operator owns these inputs. A plan is an integration approval,
// never a command or instruction read from the private target.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './publisher.ts';

export type Replay = {
  id:string, base:string, revision:string, members:string[], requires:string[],
  tree:string, date:string, message:string, patch:string,
};

export async function replay(store:string, plan:Replay, patch:Buffer,
  check:(repo:string,tree:string)=>Promise<boolean>) {
  const {base,revision,tree,date,message}=plan;
  assert([base,revision,tree].every(s=>/^[a-f0-9]{40}$/.test(s)));
  const result={revision,verified:false,approved:true};
  if(createHash('sha256').update(patch).digest('hex')!==plan.patch)
    return {...result,approved:false};
  const scratch=mkdtempDisposableSync(join(realpathSync(tmpdir()),'maxxing-replay-'));
  try {
    const repo=scratch.path;
    const fetch=['fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules'];
    run(repo,['init','--bare','--template=','--initial-branch=main','.']);
    run(repo,[...fetch,store,base]);
    run(repo,['read-tree',base]);
    run(repo,['apply','--cached','--binary','--whitespace=nowarn','-'],false,undefined,patch);
    if(run(repo,['write-tree']).toString().trim()!==tree)return {...result,approved:false};
    const id=run(repo,['-c','user.name=MAXXING','-c','user.email=maxxing@example.invalid',
      'commit-tree',tree,'-p',base,'-m',message],false,undefined,undefined,date).toString().trim();
    if(id!==revision)return {...result,revision:id,approved:false};
    if(!await check(repo,tree))return result;
    run(store,[...fetch,repo,id+':refs/verified/'+id]);
    return {...result,verified:true};
  } finally {scratch.remove()}
}
