import type { pinTargetGit } from './native_git.ts';
import type { EngineEvents } from './native_events.ts';
import { EngineFailure } from './native_failures.ts';

type Git = Pick<Awaited<ReturnType<typeof pinTargetGit>>,
  'commit' | 'landing' | 'stageRollback' | 'candidateCommit' | 'compareAndSwap'>;
type Landing = NonNullable<Awaited<ReturnType<Git['landing']>>>;

export class RollbackApplied extends Error {
  readonly recovery: NonNullable<Awaited<ReturnType<typeof recoverBrokenLanding>>>;
  constructor(recovery: RollbackApplied['recovery']) {
    super(`Rolled back unhealthy landing ${recovery.landing} as ${recovery.commit}`);
    this.recovery = recovery;
  }
}

export async function recoverBrokenLanding(git: Git, health: (tree: string, phase: 'baseline' | 'rollback') => Promise<boolean>,
  events?: EngineEvents, pinnedLanding?: Landing) {
  const landing = pinnedLanding ?? await git.landing();
  if (!landing) return null;
  async function verify(tree: string, phase: 'baseline' | 'rollback') {
    const passed = await health(tree, phase);
    events?.emit({ kind: 'health.finished', goalId: landing.goal, contractHash: landing.contractHash, outcome: passed ? 'passed' : 'failed',
      summary: `${phase} health check finished` });
    return passed;
  }
  if (await verify(landing.tree, 'baseline')) return null;
  const tree = await git.stageRollback();
  if (!await verify(tree, 'rollback')) throw new EngineFailure('unverified-base',
    `Rollback health rejected the parent of ${git.commit}; main was not changed`);
  const message = `Roll back goal ${landing.goal}\n\nRollback-Of: ${git.commit}\n`;
  const commit = await git.candidateCommit(tree, message);
  await git.compareAndSwap(git.commit, commit);
  events?.emit({ kind: 'rollback.applied', goalId: landing.goal, contractHash: landing.contractHash, commit,
    outcome: 'applied', summary: 'Restored the verified parent of the unhealthy landing' });
  return { goal: landing.goal, landing: git.commit, commit };
}
