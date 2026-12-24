import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { consumePendingActions, readRejectionFeedback } from './native_actions.ts';
import type { AttemptEvents, EngineEvents } from './native_events.ts';
import { EngineFailure } from './native_failures.ts';
import type { MarkdownGoal } from './native_markdown_goals.ts';
import { isRecord, pendingApprovals, readEvents, readJsonFile, removeFile, stateFiles, writeJsonAtomic } from './native_operator_state.ts';
import { buildWorkerSteeringBlock, resolveLandingMode, type Steering } from './native_steering.ts';

export type GoalExecution = Readonly<{
  control?: OperatorGate;
  steering?: Steering;
  markdown?: MarkdownGoal;
  guidance?: string;
  once?: boolean;
  onCounted?: (error: unknown) => void;
  triageCurrent?: () => boolean;
}>;

export function workerSteering(execution: GoalExecution): string | undefined {
  return execution.steering && buildWorkerSteeringBlock(execution.steering, { hill: execution.markdown?.hill });
}

export function needsApproval(paths: readonly string[], goalApproval: 'auto' | 'human' | undefined, steering?: Steering, selfTarget = false): boolean {
  if (!steering) return goalApproval === 'human';
  const { mode } = resolveLandingMode({ paths, goalApproval, config: steering.config, protectedPaths: steering.protectedPaths, selfTarget });
  if (mode === 'off' || mode === 'pr') throw new EngineFailure('protected-path', `Steering landing mode ${mode} does not permit local landing`);
  return mode === 'human';
}

export class QueueChanged extends EngineFailure {
  constructor() { super('superseded', 'Queue changed while waiting for approval'); }
}

export function openOperatorGate(state: string, events: EngineEvents, signal?: AbortSignal, refresh?: () => boolean) {
  const controls = ['engine.paused', 'engine.resumed', 'engine.draining'] as const;
  const journal = readEvents(state);
  let transition = journal.findLast(event => controls.some(kind => event.kind === kind))?.kind;
  // The target lease proves no previous candidate is still held by another engine.
  for (const { goalId, attemptId, commit } of pendingApprovals(journal).values()) {
    events.emit({ kind: 'approval.cancelled', goalId, attemptId, commit, summary: 'Previous engine no longer holds the candidate' });
  }
  const reported = new Set<string>();
  const pending = new Map<string, { goalId: string; attemptId: string; commit: string; requestedAt: string; summary: string }>();

  function read(retryGoal: string | false = false) {
    const actions = consumePendingActions(state, { retryGoal, pendingApprovals: pending });
    for (const problem of actions.invalid) {
      if (!reported.has(problem.path)) console.error(`Invalid operator state ${problem.path}: ${problem.error}`);
      reported.add(problem.path);
    }
    return actions;
  }

  return {
    boundary() {
      const actions = read();
      const stop = signal?.aborted ? 'stopped' : actions.draining ? 'draining' : actions.paused ? 'paused' : undefined;
      const next = stop === 'paused' ? 'engine.paused' : stop === 'draining' ? 'engine.draining' : 'engine.resumed';
      if (stop !== 'stopped' && next !== transition && (stop || transition !== undefined)) {
        events.emit({ kind: next, summary: stop === 'paused' ? 'Engine paused before next attempt' :
          stop === 'draining' ? 'Engine drained' : 'Engine resumed' });
        transition = next;
      }
      return { stop, dismissed: new Set(actions.dismissed.map(item => item.goalId)), retries: new Set(actions.retries.map(item => item.goalId)) };
    },
    retry(goalId: string) {
      const request = read(goalId).retries.find(item => item.goalId === goalId);
      if (!request) return undefined;
      // A one-shot consumes only the request. Keep the incident available
      // if the engine exits before the attempt produces a new verdict.
      const path = join(state, stateFiles.failures);
      const failures = readJsonFile(path);
      if (failures !== undefined && !isRecord(failures)) throw new Error('Invalid failures.json');
      if (request.resetBudget && failures && Object.hasOwn(failures, goalId)) {
        delete failures[goalId];
        writeJsonAtomic(path, failures);
      }
      if (request.resetBudget) {
        removeFile(join(state, stateFiles.escalations, `${goalId}.json`));
        removeFile(join(state, stateFiles.escalations, `${goalId}.md`));
      }
      const rejection = readRejectionFeedback(state, goalId).at(-1)?.feedback;
      const guidance = [request.guidance, rejection && `Previous operator rejection: ${rejection}`].filter(Boolean).join('\n') || undefined;
      return { guidance, once: !request.resetBudget };
    },
    async approve(goalId: string, attemptId: string, commit: string, activity?: AttemptEvents): Promise<void> {
      const summary = 'Verified candidate is waiting for operator approval';
      activity?.phase('awaiting-approval');
      pending.set(goalId, { goalId, attemptId, commit, requestedAt: new Date().toISOString(), summary });
      events.emit({ kind: 'approval.requested', goalId, attemptId, commit, summary });
      let decided = false;
      try {
        for (;;) {
          if (signal?.aborted) throw new EngineFailure('interrupted', 'Approval wait interrupted');
          if (refresh?.()) throw new QueueChanged();
          const actions = read();
          const decision = actions.approvals.find(item => item.goalId === goalId);
          decided = decision !== undefined;
          if (actions.dismissed.some(item => item.goalId === goalId)) throw new EngineFailure('interrupted', 'Goal dismissed during approval');
          if (decision?.decision === 'approve') return;
          if (decision?.decision === 'reject') throw new EngineFailure('operator-rejected', 'Operator rejected the candidate');
          if (actions.draining) throw new EngineFailure('interrupted', 'Engine drained while waiting for approval');
          await sleep(250, undefined, { signal }).catch(error => {
            if (!signal?.aborted) throw error;
          });
        }
      } finally {
        pending.delete(goalId);
        if (!decided) events.emit({ kind: 'approval.cancelled', goalId, attemptId, commit, summary: 'Engine discarded the held candidate' });
      }
    },
  };
}

export type OperatorGate = ReturnType<typeof openOperatorGate>;
