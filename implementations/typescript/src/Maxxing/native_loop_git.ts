import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { goalHash, type Goal } from './native_contracts.ts';
import { EngineFailure } from './native_failures.ts';
import { executable, pinGit } from './native_git.ts';

export async function readLandedTrailers(chunks: AsyncIterable<Buffer>, goalIds: ReadonlySet<string>) {
  const landed = new Set<string>();
  const decoder = new StringDecoder('utf8');
  let pending = '';
  function record(value: string) {
    const id = value.trim();
    if (goalIds.has(id)) landed.add(id);
  }
  for await (const chunk of chunks) {
    const fields = (pending + decoder.write(chunk)).split('\0');
    pending = fields.pop() ?? '';
    for (const field of fields) record(field);
  }
  record(pending + decoder.end());
  return landed;
}

export async function readMainLanded(repository: string, goalIds: ReadonlySet<string>, getContract: (id: string) => Goal,
  landingTip?: string, contractHash: (goal: Goal) => string = goalHash): Promise<ReadonlySet<string>> {
  if (goalIds.size === 0) return new Set();
  const pinned = await pinGit(repository);
  if (landingTip !== undefined && pinned.commit !== landingTip) throw new EngineFailure('superseded', 'Main changed while reading landed goals');
  const git = spawn(executable, [
    `--git-dir=${repository}`, 'log', '--no-notes', '--no-show-signature', '-z',
    '--format=%(trailers:key=Goal-Id,valueonly,separator=%x00)', pinned.commit, '--',
  ], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' },
  });
  const exited = once(git, 'close').then(([code, signal]) => {
    if (code !== 0) throw new Error(`git log failed (${signal ?? code})`);
  });
  const [landed] = await Promise.all([readLandedTrailers(git.stdout, goalIds), exited]);
  return pinned.completedGoals(Array.from(landed, id => {
    const goal = getContract(id);
    return { 'Goal-Id': id, 'Ambition-Id': goal.ambitionId, 'Contract-Hash': contractHash(goal) };
  }));
}
