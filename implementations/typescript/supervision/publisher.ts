import { publishVerified } from '../src/Maxxing/native_git_history.ts';
// Trusted operator boundary. No imports from a target or integration checkout.
import { execFileSync } from 'node:child_process';
import { mkdtempDisposableSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const oid = /^[0-9a-f]{40}$/;
export const origin = 'https://github.com/jonmagic/maxxing.git';
const git = '/usr/bin/git';
const clean = { PATH: '/opt/homebrew/bin:/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
export function run(repo:string, args:string[], remote=false, hook?:string, input?:Buffer, date?:string) {
  const env = remote ? {...clean, HOME:process.env.HOME, GH_NO_UPDATE_NOTIFIER:'1', GIT_ALLOW_PROTOCOL:'https'} :
    {...clean, HOME:repo, GIT_ALLOW_PROTOCOL:'file'};
  return execFileSync(git, ['--no-replace-objects','-c','core.hooksPath='+(hook ?? '/dev/null'),
    '-c','maintenance.auto=false','-c','gc.auto=0','-c','transfer.fsckObjects=true',
    '-c','http.followRedirects=false','-c','credential.helper=',
    ...(remote ? ['-c','credential.helper=!/opt/homebrew/bin/gh auth git-credential'] : []), ...args],
    {cwd:repo,env:date ? {...env,GIT_AUTHOR_DATE:date,GIT_COMMITTER_DATE:date} : env,timeout:90000,maxBuffer:64*1024*1024,stdio:['pipe','pipe','pipe'],input});
}
export function advertised(remote:string, branch:string) {
  assert(branch==='main'||branch==='maxxing/landings');
  const ref='refs/heads/'+branch;
  const bytes=run('/private/tmp',['ls-remote','--exit-code',remote,ref],remote===origin).toString();
  const sha=bytes.slice(0,40);
  assert(oid.test(sha)&&bytes===sha+'\t'+ref+'\n');
  return sha;
}

// The operator protocol uses a single exact fetch, non-forced push and independent readback.
// Pin the advertised old value with the same pre-push guard as native_remote_sync.ts.
export async function publish(store:string, branch:string, before:string, after:string, authorize:()=>boolean|string, remote=origin) {
  assert(oid.test(before)&&oid.test(after)&&before!==after);
  assert(branch==='main'||branch==='maxxing/landings');
  const online=remote===origin;
  assert(online || (realpathSync(remote)===remote && remote.startsWith('/private/')));
  const scratch=mkdtempDisposableSync(join(realpathSync(tmpdir()),'maxxing-publish-'));
  try {
    const repo=scratch.path, ref='refs/heads/'+branch;
    run(repo,['init','--bare','--template=','--initial-branch=main','.']);
    run(repo,['fetch','--no-write-fetch-head','--no-tags','--no-recurse-submodules',store,after]);
    run(repo,['merge-base','--is-ancestor',before,after]);
    if(advertised(remote,branch)!==before)throw Error('changed');
    const approval=authorize();
    if(approval!==true)return {blocked:approval==='policy'?'policy':'hold'};
    try { await publishVerified(async (args, hook) => run(repo,args,online,hook),repo,remote,ref,before,after); }
    catch(error) {
      if(advertised(remote,branch)===after)return;
      const message=String((error as {stderr?:Buffer}).stderr);
      if(/GH006|GH013|protected branch|permission denied|requested URL returned error: 403/i.test(message))return {blocked:'policy'};
      throw Error('unconfirmed');
    }
  } finally {scratch.remove()}
}
