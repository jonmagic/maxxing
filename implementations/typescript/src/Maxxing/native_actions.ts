import { randomBytes } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, readdirSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import {
  appendEvent, assertGoalId, ensurePrivateDirectory, hasCode, isCommitId, isGoalId, isRecord, isToken,
  pendingApprovals, readEvents, readJsonFile, readTextFile, removeFile, requireDirectory, sanitizeText, stateFiles, writeJsonAtomic,
} from './native_operator_state.ts';
import type { PendingApproval } from './native_operator_state.ts';

// Operator actions only write small state files. A running engine picks them up on its next tick through
// consumePendingActions, so no action ever waits on or blocks the engine.
export type PauseRecord = Readonly<{ pausedAt: string; reason?: string }>;
export type DrainRecord = Readonly<{ requestedAt: string; reason?: string }>;
export type RetryRequest = Readonly<{ goalId: string; requestedAt: string; guidance?: string; resetBudget: boolean }>;
export type DismissRecord = Readonly<{ goalId: string; dismissedAt: string; reason?: string }>;
export type ApprovalDecision = 'approve' | 'reject';
export type ApprovalRecord = Readonly<{
  goalId: string;
  decision: ApprovalDecision;
  expectedAttemptId: string;
  expectedCommit: string;
  feedback?: string;
  decidedAt: string;
}>;
export type ApprovalInput = Readonly<{ decision: ApprovalDecision; expectedAttemptId: string; expectedCommit: string; feedback?: string }>;
export type RejectionFeedback = Readonly<{ attemptId: string; commit: string; feedback: string; decidedAt: string }>;
type Clock = Readonly<{ now?: () => Date }>;

export const maxReasonBytes = 1024;
export const maxGuidanceBytes = 4096;
export const maxFeedbackBytes = 4096;

function timestamp(options: Clock): string {
  return (options.now ?? (() => new Date()))().toISOString();
}

function bounded(value: string | undefined, limit: number): string | undefined {
  if (value === undefined) return undefined;
  const text = sanitizeText(value, limit).trim();
  return text ? text : undefined;
}

function goalFile(stateDir: string, directory: string, goalId: string, suffix = '.json'): string {
  return join(stateDir, directory, `${assertGoalId(goalId)}${suffix}`);
}

export function readPause(stateDir: string): PauseRecord | undefined {
  const value = readJsonFile(join(stateDir, stateFiles.paused));
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.pausedAt !== 'string') throw new Error('Invalid paused.json');
  return Object.freeze({ pausedAt: value.pausedAt, ...(typeof value.reason === 'string' ? { reason: value.reason } : {}) });
}

export function readDrain(stateDir: string): DrainRecord | undefined {
  const value = readJsonFile(join(stateDir, stateFiles.drain));
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.requestedAt !== 'string') throw new Error('Invalid drain.json');
  return Object.freeze({ requestedAt: value.requestedAt, ...(typeof value.reason === 'string' ? { reason: value.reason } : {}) });
}

// Idempotent: pausing an already paused engine keeps the original record.
export function pauseEngine(stateDir: string, reason?: string, options: Clock = {}): PauseRecord {
  requireDirectory(stateDir);
  const existing = readPause(stateDir);
  if (existing) return existing;
  const text = bounded(reason, maxReasonBytes);
  const record: PauseRecord = Object.freeze({ pausedAt: timestamp(options), ...(text ? { reason: text } : {}) });
  writeJsonAtomic(join(stateDir, stateFiles.paused), record);
  appendEvent(stateDir, { kind: 'action.applied', category: 'pause', summary: 'Pause requested', ts: record.pausedAt });
  return record;
}

// Clears both pause and drain so the engine resumes normal scheduling.
export function resumeEngine(stateDir: string, options: Clock = {}): Readonly<{ resumed: boolean }> {
  requireDirectory(stateDir);
  const paused = removeFile(join(stateDir, stateFiles.paused));
  const drained = removeFile(join(stateDir, stateFiles.drain));
  if (paused || drained) appendEvent(stateDir, { kind: 'action.applied', category: 'resume', summary: 'Resume requested', ts: timestamp(options) });
  return Object.freeze({ resumed: paused || drained });
}

// Drain lets the active attempt finish and then stops picking new goals.
export function drainEngine(stateDir: string, reason?: string, options: Clock = {}): DrainRecord {
  requireDirectory(stateDir);
  const existing = readDrain(stateDir);
  if (existing) return existing;
  const text = bounded(reason, maxReasonBytes);
  const record: DrainRecord = Object.freeze({ requestedAt: timestamp(options), ...(text ? { reason: text } : {}) });
  writeJsonAtomic(join(stateDir, stateFiles.drain), record);
  appendEvent(stateDir, { kind: 'action.applied', category: 'drain', summary: 'Drain requested', ts: record.requestedAt });
  return record;
}

function canRetryOnce(stateDir: string, goalId: string): boolean {
  const escalation = readJsonFile(goalFile(stateDir, stateFiles.escalations, goalId));
  const failures = readJsonFile(join(stateDir, stateFiles.failures));
  return isRecord(escalation) && escalation.goalId === goalId && isRecord(failures) && Object.hasOwn(failures, goalId) &&
    !readJsonFile(goalFile(stateDir, stateFiles.dismissed, goalId));
}

export function requestGoalRetry(stateDir: string, goalId: string, guidance?: string, options: Clock & { once?: boolean } = {}): RetryRequest {
  requireDirectory(stateDir);
  assertGoalId(goalId);
  const text = bounded(guidance, maxGuidanceBytes);
  if (options.once) {
    if (!canRetryOnce(stateDir, goalId) ||
        readJsonFile(goalFile(stateDir, stateFiles.retryRequests, goalId))) {
      throw new Error('A single retry requires an escalated goal without a dismissal or pending retry');
    }
  }
  const record: RetryRequest = Object.freeze({ goalId, requestedAt: timestamp(options), ...(text ? { guidance: text } : {}), resetBudget: !options.once });
  writeJsonAtomic(goalFile(stateDir, stateFiles.retryRequests, goalId), record, options.once === true);
  if (!options.once) removeFile(goalFile(stateDir, stateFiles.dismissed, goalId));
  appendEvent(stateDir, { kind: 'action.applied', category: 'retry', goalId, summary: options.once ? 'Single retry requested without resetting budget' : text ? 'Retry requested with guidance' : 'Retry requested', ts: record.requestedAt });
  return record;
}

export function dismissGoal(stateDir: string, goalId: string, reason?: string, options: Clock = {}): DismissRecord {
  requireDirectory(stateDir);
  assertGoalId(goalId);
  const text = bounded(reason, maxReasonBytes);
  const record: DismissRecord = Object.freeze({ goalId, dismissedAt: timestamp(options), ...(text ? { reason: text } : {}) });
  writeJsonAtomic(goalFile(stateDir, stateFiles.dismissed, goalId), record);
  removeFile(goalFile(stateDir, stateFiles.retryRequests, goalId));
  appendEvent(stateDir, { kind: 'action.applied', category: 'dismiss', goalId, summary: 'Goal dismissed', ts: record.dismissedAt });
  return record;
}

export class StaleApprovalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleApprovalError';
  }
}

// Records an approve or reject decision for the attempt that is waiting right now. The caller must name the exact
// attempt and commit it reviewed, so a decision about an older attempt can never apply to a newer one.
export function decideApproval(stateDir: string, goalId: string, input: ApprovalInput,
  options: Clock & Readonly<{ pending?: PendingApproval }> = {}): ApprovalRecord {
  requireDirectory(stateDir);
  assertGoalId(goalId);
  if (input.decision !== 'approve' && input.decision !== 'reject') throw new Error('Decision must be approve or reject');
  if (!isToken(input.expectedAttemptId)) throw new Error('Expected attempt id is invalid');
  if (!isCommitId(input.expectedCommit)) throw new Error('Expected commit must be a full 40 or 64 character SHA');
  const pending = options.pending ?? pendingApprovals(readEvents(stateDir, { goalId })).get(goalId);
  if (!pending || pending.goalId !== goalId) throw new StaleApprovalError(`No approval is pending for ${goalId}`);
  if (pending.attemptId !== input.expectedAttemptId || pending.commit !== input.expectedCommit) {
    throw new StaleApprovalError(`Stale approval for ${goalId}: pending attempt ${pending.attemptId} at ${pending.commit}`);
  }
  const feedback = bounded(input.feedback, maxFeedbackBytes);
  const record: ApprovalRecord = Object.freeze({
    goalId, decision: input.decision, expectedAttemptId: input.expectedAttemptId, expectedCommit: input.expectedCommit,
    ...(feedback ? { feedback } : {}), decidedAt: timestamp(options),
  });
  try { writeJsonAtomic(goalFile(stateDir, stateFiles.approvals, goalId), record, true); }
  catch (error) {
    if (hasCode(error, 'EEXIST')) throw new StaleApprovalError(`A decision is already recorded for ${goalId}`);
    throw error;
  }
  appendEvent(stateDir, {
    kind: 'action.applied', category: record.decision, goalId,
    attemptId: record.expectedAttemptId, commit: record.expectedCommit,
    summary: 'Approval decision submitted', ts: record.decidedAt,
  });
  return record;
}

function appendRejection(stateDir: string, record: ApprovalRecord): void {
  const path = goalFile(stateDir, stateFiles.approvals, record.goalId, '.rejections.jsonl');
  ensurePrivateDirectory(join(stateDir, stateFiles.approvals));
  const entry: RejectionFeedback = { attemptId: record.expectedAttemptId, commit: record.expectedCommit, feedback: record.feedback ?? '', decidedAt: record.decidedAt };
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(entry)}\n`);
  } finally {
    closeSync(fd);
  }
}

// Returns every rejection recorded for a goal, oldest first, so the next attempt can see all reviewer feedback.
export function readRejectionFeedback(stateDir: string, goalId: string): RejectionFeedback[] {
  const text = readTextFile(goalFile(stateDir, stateFiles.approvals, goalId, '.rejections.jsonl'));
  if (text === undefined) return [];
  const entries: RejectionFeedback[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isRecord(value) && typeof value.attemptId === 'string' && typeof value.commit === 'string' &&
        typeof value.feedback === 'string' && typeof value.decidedAt === 'string') {
        entries.push(Object.freeze({ attemptId: value.attemptId, commit: value.commit, feedback: value.feedback, decidedAt: value.decidedAt }));
      }
    } catch {
      // Skip a torn line rather than dropping all feedback.
    }
  }
  return entries;
}

export function parseRetryRequest(value: unknown, goalId: string, stateDir?: string): RetryRequest {
  if (!isRecord(value) || value.goalId !== goalId || typeof value.requestedAt !== 'string' || typeof value.resetBudget !== 'boolean' ||
    (value.guidance !== undefined && typeof value.guidance !== 'string')) throw new Error('invalid retry request');
  // A one-shot request is valid only while its matching escalation still exists.
  if (!value.resetBudget && stateDir !== undefined && !canRetryOnce(stateDir, goalId)) throw new Error('invalid retry request');
  return Object.freeze({ goalId, requestedAt: value.requestedAt, ...(typeof value.guidance === 'string' ? { guidance: sanitizeText(value.guidance, maxGuidanceBytes) } : {}), resetBudget: value.resetBudget });
}

export function parseDismissRecord(value: unknown, goalId: string): DismissRecord {
  if (!isRecord(value) || value.goalId !== goalId || typeof value.dismissedAt !== 'string' ||
    (value.reason !== undefined && typeof value.reason !== 'string')) throw new Error('invalid dismissal');
  return Object.freeze({ goalId, dismissedAt: value.dismissedAt, ...(typeof value.reason === 'string' ? { reason: value.reason } : {}) });
}

export function parseApprovalRecord(value: unknown, goalId: string): ApprovalRecord {
  if (!isRecord(value) || value.goalId !== goalId || (value.decision !== 'approve' && value.decision !== 'reject') ||
    !isToken(value.expectedAttemptId) || !isCommitId(value.expectedCommit) || typeof value.decidedAt !== 'string' ||
    (value.feedback !== undefined && typeof value.feedback !== 'string')) throw new Error('invalid approval');
  return Object.freeze({
    goalId, decision: value.decision, expectedAttemptId: value.expectedAttemptId, expectedCommit: value.expectedCommit,
    ...(typeof value.feedback === 'string' ? { feedback: value.feedback } : {}), decidedAt: value.decidedAt,
  });
}

type GoalEntry = Readonly<{ goalId: string; path: string }>;

function goalEntries(stateDir: string, directory: string): GoalEntry[] {
  const root = join(stateDir, directory);
  const info = lstatSync(root, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isDirectory()) throw new Error(`${directory} is not a directory`);
  return readdirSync(root).filter(name => name.endsWith('.json') && !name.startsWith('.')).sort().map(name => ({ goalId: name.slice(0, -5), path: join(root, name) }));
}

// Moves a request aside before reading it, so a decision written during this tick is never deleted unread.
function claim(path: string): string | undefined {
  const claimed = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.claimed`;
  try {
    renameSync(path, claimed);
    return claimed;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

function restore(claimed: string, path: string): void {
  if (!lstatSync(path, { throwIfNoEntry: false })) renameSync(claimed, path);
  else removeFile(claimed);
}

export type InvalidActionFile = Readonly<{ path: string; error: string }>;
export type PendingActions = Readonly<{
  paused?: PauseRecord;
  draining?: DrainRecord;
  retries: readonly RetryRequest[];
  dismissed: readonly DismissRecord[];
  approvals: readonly ApprovalRecord[];
  staleApprovals: readonly ApprovalRecord[];
  invalid: readonly InvalidActionFile[];
}>;

// Collects operator requests for one engine tick. Retry requests and approvals are consumed; dismissals stay as
// persistent markers. Approvals apply only when they match the engine's pending attempt and commit exactly; any other
// approval is stale and discarded. Malformed files are reported and left for a person to inspect.
export function consumePendingActions(stateDir: string, options: Clock & Readonly<{
  pendingApprovals?: ReadonlyMap<string, PendingApproval>;
  retryGoal?: string | false;
}> = {}): PendingActions {
  requireDirectory(stateDir);
  const invalid: InvalidActionFile[] = [];
  const note = (path: string, error: unknown): void => {
    invalid.push(Object.freeze({ path, error: error instanceof Error ? error.message : String(error) }));
  };
  let paused: PauseRecord | undefined;
  let draining: DrainRecord | undefined;
  try {
    paused = readPause(stateDir);
  } catch (error) {
    note(join(stateDir, stateFiles.paused), error);
    paused = Object.freeze({ pausedAt: timestamp(options), reason: 'paused.json is malformed' });
  }
  try {
    draining = readDrain(stateDir);
  } catch (error) {
    note(join(stateDir, stateFiles.drain), error);
    draining = Object.freeze({ requestedAt: timestamp(options), reason: 'drain.json is malformed' });
  }

  const retries: RetryRequest[] = [];
  for (const { goalId, path } of goalEntries(stateDir, stateFiles.retryRequests)) {
    if (!isGoalId(goalId)) {
      note(path, 'invalid goal id in file name');
      continue;
    }
    if (options.retryGoal !== undefined && options.retryGoal !== goalId) {
      try {
        const value = readJsonFile(path);
        if (value !== undefined) retries.push(parseRetryRequest(value, goalId, stateDir));
      } catch (error) { note(path, error); }
      continue;
    }
    const claimed = claim(path);
    if (!claimed) continue;
    try {
      retries.push(parseRetryRequest(readJsonFile(claimed), goalId, stateDir));
      removeFile(claimed);
    } catch (error) {
      restore(claimed, path);
      note(path, error);
    }
  }

  const dismissed: DismissRecord[] = [];
  for (const { goalId, path } of goalEntries(stateDir, stateFiles.dismissed)) {
    try {
      if (!isGoalId(goalId)) throw new Error('invalid goal id in file name');
      dismissed.push(parseDismissRecord(readJsonFile(path), goalId));
    } catch (error) {
      note(path, error);
    }
  }

  const pending = options.pendingApprovals ?? pendingApprovals(readEvents(stateDir));
  const approvals: ApprovalRecord[] = [];
  const staleApprovals: ApprovalRecord[] = [];
  for (const { goalId, path } of goalEntries(stateDir, stateFiles.approvals)) {
    if (!isGoalId(goalId)) {
      note(path, 'invalid goal id in file name');
      continue;
    }
    const claimed = claim(path);
    if (!claimed) continue;
    let record: ApprovalRecord;
    try {
      record = parseApprovalRecord(readJsonFile(claimed), goalId);
    } catch (error) {
      restore(claimed, path);
      note(path, error);
      continue;
    }
    removeFile(claimed);
    const expected = pending.get(goalId);
    const matches = expected !== undefined && expected.attemptId === record.expectedAttemptId && expected.commit === record.expectedCommit;
    (matches ? approvals : staleApprovals).push(record);
    appendEvent(stateDir, matches
      ? { kind: 'approval.decided', goalId, attemptId: record.expectedAttemptId, commit: record.expectedCommit, outcome: record.decision, summary: `Operator ${record.decision === 'approve' ? 'approved' : 'rejected'} attempt`, ts: timestamp(options) }
      : { kind: 'approval.stale', goalId, attemptId: record.expectedAttemptId, commit: record.expectedCommit, outcome: record.decision, summary: 'Discarded a stale approval decision', ts: timestamp(options) });
    if (matches && record.decision === 'reject') appendRejection(stateDir, record);
  }

  return Object.freeze({
    ...(paused ? { paused } : {}), ...(draining ? { draining } : {}),
    retries: Object.freeze(retries), dismissed: Object.freeze(dismissed), approvals: Object.freeze(approvals),
    staleApprovals: Object.freeze(staleApprovals), invalid: Object.freeze(invalid),
  });
}
