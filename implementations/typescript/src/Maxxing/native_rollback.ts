import type { pinTargetGit } from './native_git.ts';

type Git = Pick<Awaited<ReturnType<typeof pinTargetGit>>,
  'commit' | 'landing' | 'stageRollback' | 'candidateCommit' | 'compareAndSwap'>;

export async function recoverBrokenLanding(git: Git, health: (tree: string, phase: 'baseline' | 'rollback') => Promise<boolean>) {
  const landing = await git.landing();
  if (!landing || await health(landing.tree, 'baseline')) return null;
  const tree = await git.stageRollback();
  if (!await health(tree, 'rollback')) throw new Error(`Rollback health rejected the parent of ${git.commit}; main was not changed`);
  const message = `Roll back goal ${landing.goal}\n\nRollback-Of: ${git.commit}\n`;
  const commit = await git.candidateCommit(tree, message);
  await git.compareAndSwap(git.commit, commit);
  return { goal: landing.goal, landing: git.commit, commit };
}
