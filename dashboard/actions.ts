import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { decideApproval, dismissGoal, drainEngine, pauseEngine, requestGoalRetry, resumeEngine, StaleApprovalError } from '../implementations/typescript/src/Maxxing/native_actions.ts';
import { idPattern, targetIds } from './status.ts';
import type { Status, TargetRun } from './status.ts';

export type Controls = { pause: boolean; task: boolean };
export type ActionResult = { code: number; body: Record<string, unknown> };

const pauseActions = new Set(['pause', 'resume', 'drain']);
const taskActions = new Set(['retry', 'dismiss', 'approve', 'reject']);
const guidanceCap = 500;
const feedbackCap = 1000;
const reasonCap = 200;

export function newToken(): string {
  return randomBytes(24).toString('hex');
}

export function tokenMatches(expected: string, given: string | undefined): boolean {
  if (!given) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(given);
  return left.length === right.length && timingSafeEqual(left, right);
}

// Operator text lands in engine files, so keep it to one bounded line of plain characters.
function clean(value: unknown, cap: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const line = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, cap);
  return line === '' ? undefined : line;
}

const reject = (code: number, error: string): ActionResult => ({ code, body: { error } });

export function actionKind(name: string): 'pause' | 'task' | undefined {
  return pauseActions.has(name) ? 'pause' : taskActions.has(name) ? 'task' : undefined;
}

export async function applyAction(name: string, input: unknown, controls: Controls, targets: readonly TargetRun[],
  snapshot: Status): Promise<ActionResult> {
  const kind = actionKind(name);
  if (!kind) return reject(404, 'Unknown action');
  if (!controls[kind]) return reject(403, 'This action is disabled');
  const body = input !== null && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const ids = targetIds(targets);
  const index = typeof body.target === 'string' ? ids.indexOf(body.target) : -1;
  if (index < 0) return reject(400, 'Unknown target');
  const { state } = targets[index];
  const found = snapshot.runs.find(run => run.id === ids[index]);
  if (!found || found.error) return reject(409, 'Target is unavailable');
  const base = await lstat(state).catch(() => undefined);
  if (!base?.isDirectory()) return reject(409, 'Target state is unavailable');
  if (kind === 'pause') {
    if (name === 'pause') pauseEngine(state, clean(body.reason, reasonCap));
    else if (name === 'drain') drainEngine(state, clean(body.reason, reasonCap));
    else resumeEngine(state);
    return { code: 200, body: { ok: true, action: name } };
  }

  const goalId = typeof body.goal === 'string' ? body.goal : '';
  const goal = idPattern.test(goalId) ? found.goals.find(candidate => candidate.id === goalId) : undefined;
  const approval = found.approvals.find(candidate => candidate.goalId === goalId);
  if (!goal && !approval) return reject(400, 'Unknown goal');

  if (name === 'approve' || name === 'reject') {
    if (!approval) return reject(409, 'No approval is pending for this goal');
    if (body.expectedAttemptId !== approval.attemptId || body.expectedCommit !== approval.commit) {
      return reject(409, 'The candidate changed; reload and review it again');
    }
    const feedback = clean(body.feedback, feedbackCap);
    if (name === 'reject' && !feedback) return reject(400, 'Rejecting needs feedback');
    try {
      decideApproval(state, goalId, { decision: name, expectedAttemptId: approval.attemptId, expectedCommit: approval.commit, feedback });
    } catch (error) {
      if (error instanceof StaleApprovalError) return reject(409, error.message);
      throw error;
    }
    return { code: 200, body: { ok: true, action: name } };
  }

  if (goal?.state === 'landed') return reject(409, 'This goal already landed');
  if (name === 'retry') requestGoalRetry(state, goalId, clean(body.guidance, guidanceCap));
  else dismissGoal(state, goalId, clean(body.reason, reasonCap));
  return { code: 200, body: { ok: true, action: name } };
}
