import { randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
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

async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const meta = await lstat(path);
  if (!meta.isDirectory() || meta.isSymbolicLink()) throw new Error('Unsafe state directory');
}

// A temporary file renamed into place means the engine never reads a half-written document.
async function writeAtomic(path: string, document: unknown, exclusive = false): Promise<boolean> {
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(`${JSON.stringify(document)}\n`);
  } finally {
    await file.close();
  }
  try {
    if (exclusive) await link(temporary, path);
    else await rename(temporary, path);
    return true;
  } catch (error) {
    if (exclusive && (error as { code?: string })?.code === 'EEXIST') return false;
    throw error;
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

async function remove(path: string): Promise<void> {
  await unlink(path).catch(error => {
    if (error?.code !== 'ENOENT') throw error;
  });
}

async function recordEvent(state: string, action: string, goalId: string | undefined, summary: string): Promise<void> {
  const line = JSON.stringify({
    version: 1, ts: new Date().toISOString(), kind: 'action.applied', ...(goalId ? { goalId } : {}),
    outcome: 'applied', category: action, summary,
  });
  const file = await open(join(state, 'events.jsonl'),
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    await file.write(`${line}\n`);
  } finally {
    await file.close();
  }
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
  const at = new Date().toISOString();

  if (kind === 'pause') {
    if (name === 'pause') {
      await writeAtomic(join(state, 'paused.json'), { pausedAt: at, ...(clean(body.reason, reasonCap) ? { reason: clean(body.reason, reasonCap) } : {}) });
    } else if (name === 'drain') {
      await writeAtomic(join(state, 'drain.json'), { requestedAt: at });
    } else {
      // Resuming normal work also cancels a pending drain.
      await remove(join(state, 'paused.json'));
      await remove(join(state, 'drain.json'));
    }
    await recordEvent(state, name, undefined, `Operator ${name === 'resume' ? 'resumed' : name === 'pause' ? 'paused' : 'requested drain of'} the engine`);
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
    await privateDirectory(join(state, 'approvals'));
    const written = await writeAtomic(join(state, 'approvals', `${goalId}.json`), {
      goalId, decision: name, expectedAttemptId: approval.attemptId, expectedCommit: approval.commit,
      ...(feedback ? { feedback } : {}), decidedAt: at,
    }, true);
    if (!written) return reject(409, 'A decision is already recorded for this goal');
    await recordEvent(state, name, goalId, `Operator ${name === 'approve' ? 'approved' : 'rejected'} the candidate`);
    return { code: 200, body: { ok: true, action: name } };
  }

  if (goal?.state === 'landed') return reject(409, 'This goal already landed');
  if (name === 'retry') {
    const guidance = clean(body.guidance, guidanceCap);
    await privateDirectory(join(state, 'retry-requests'));
    await writeAtomic(join(state, 'retry-requests', `${goalId}.json`), {
      goalId, requestedAt: at, ...(guidance ? { guidance } : {}), resetBudget: true,
    });
    // A retry brings a dismissed goal back.
    await remove(join(state, 'dismissed', `${goalId}.json`));
    await recordEvent(state, name, goalId, 'Operator requested a retry');
  } else {
    const reason = clean(body.reason, reasonCap);
    await privateDirectory(join(state, 'dismissed'));
    await writeAtomic(join(state, 'dismissed', `${goalId}.json`), { goalId, dismissedAt: at, ...(reason ? { reason } : {}) });
    await recordEvent(state, name, goalId, 'Operator dismissed the goal');
  }
  return { code: 200, body: { ok: true, action: name } };
}
