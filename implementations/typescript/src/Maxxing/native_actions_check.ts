import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  consumePendingActions, decideApproval, dismissGoal, drainEngine, pauseEngine, readDrain, readPause, readRejectionFeedback,
  requestGoalRetry, resumeEngine, StaleApprovalError,
} from './native_actions.ts';
import { appendEvent, pendingApprovals, readEvents, stateFiles } from './native_operator_state.ts';

const commitA = 'a'.repeat(40);
const commitB = 'b'.repeat(40);

function clock(start = Date.parse('2026-01-01T00:00:00Z')): () => Date {
  let tick = 0;
  return () => new Date(start + 1000 * tick++);
}

function requestApproval(stateDir: string, goalId: string, attemptId: string, commit: string): void {
  appendEvent(stateDir, { kind: 'approval.requested', goalId, attemptId, commit, summary: 'Ready for review' });
}

function checkPauseDrain(stateDir: string): void {
  const now = clock();
  const first = pauseEngine(stateDir, 'deploy\u0000 freeze', { now });
  assert.equal(first.reason, 'deploy freeze');
  assert.deepEqual(pauseEngine(stateDir, 'other', { now }), first, 'pause is idempotent');
  assert.deepEqual(readPause(stateDir), first);
  drainEngine(stateDir, 'maintenance', { now });
  assert.ok(readDrain(stateDir));
  assert.deepEqual(consumePendingActions(stateDir).paused, first);
  assert.ok(consumePendingActions(stateDir).draining);
  assert.equal(resumeEngine(stateDir, { now }).resumed, true);
  assert.equal(readPause(stateDir), undefined);
  assert.equal(readDrain(stateDir), undefined);
  assert.equal(resumeEngine(stateDir, { now }).resumed, false, 'resume of a running engine is a no-op');
  const events = readEvents(stateDir);
  assert.ok(events.every(event => event.kind === 'action.applied'));
  assert.deepEqual(events.map(event => event.category), ['pause', 'drain', 'resume']);
}

function checkRetryAndDismiss(stateDir: string): void {
  const long = 'x'.repeat(10_000);
  const retry = requestGoalRetry(stateDir, 'fix-login', `try smaller\r\n${long}`);
  assert.equal(retry.resetBudget, true);
  assert.ok(Buffer.byteLength(retry.guidance ?? '') <= 4096);
  assert.ok(retry.guidance?.startsWith('try smaller\n'));
  assert.throws(() => requestGoalRetry(stateDir, '../escape'), /goal id/i);
  assert.throws(() => dismissGoal(stateDir, 'Bad Id'), /goal id/i);

  dismissGoal(stateDir, 'fix-login', 'not needed');
  assert.equal(existsSync(join(stateDir, stateFiles.retryRequests, 'fix-login.json')), false, 'dismiss clears a pending retry');
  requestGoalRetry(stateDir, 'fix-login');
  assert.equal(existsSync(join(stateDir, stateFiles.dismissed, 'fix-login.json')), false, 'retry clears a dismissal');

  dismissGoal(stateDir, 'old-idea');
  const first = consumePendingActions(stateDir);
  assert.deepEqual(first.retries.map(item => item.goalId), ['fix-login']);
  assert.deepEqual(first.dismissed.map(item => item.goalId), ['old-idea']);
  const second = consumePendingActions(stateDir);
  assert.equal(second.retries.length, 0, 'retries are consumed once');
  assert.deepEqual(second.dismissed.map(item => item.goalId), ['old-idea'], 'dismissals persist');
}

function checkApprovals(stateDir: string): void {
  assert.throws(() => decideApproval(stateDir, 'ship-it', { decision: 'approve', expectedAttemptId: 'a1', expectedCommit: commitA }), StaleApprovalError);
  requestApproval(stateDir, 'ship-it', 'a1', commitA);
  assert.throws(() => decideApproval(stateDir, 'ship-it', { decision: 'approve', expectedAttemptId: 'a1', expectedCommit: 'abc123' }), /full 40 or 64/);
  assert.throws(() => decideApproval(stateDir, 'ship-it', { decision: 'maybe' as 'approve', expectedAttemptId: 'a1', expectedCommit: commitA }), /approve or reject/);
  assert.throws(() => decideApproval(stateDir, 'ship-it', { decision: 'approve', expectedAttemptId: 'a1', expectedCommit: commitB }), StaleApprovalError);

  decideApproval(stateDir, 'ship-it', { decision: 'reject', expectedAttemptId: 'a1', expectedCommit: commitA, feedback: 'add a test' });
  const rejected = consumePendingActions(stateDir);
  assert.deepEqual(rejected.approvals.map(item => item.decision), ['reject']);
  assert.equal(pendingApprovals(readEvents(stateDir)).has('ship-it'), false, 'consuming settles the request');

  requestApproval(stateDir, 'ship-it', 'a2', commitB);
  assert.throws(() => decideApproval(stateDir, 'ship-it', { decision: 'approve', expectedAttemptId: 'a1', expectedCommit: commitA }), StaleApprovalError,
    'an old attempt cannot be approved after a new one is waiting');
  decideApproval(stateDir, 'ship-it', { decision: 'reject', expectedAttemptId: 'a2', expectedCommit: commitB, feedback: 'name the flag' });
  consumePendingActions(stateDir);
  assert.deepEqual(readRejectionFeedback(stateDir, 'ship-it').map(item => item.feedback), ['add a test', 'name the flag']);

  // A decision that was valid when written becomes stale if the engine moved on before the next tick.
  requestApproval(stateDir, 'ship-it', 'a3', commitA);
  decideApproval(stateDir, 'ship-it', { decision: 'approve', expectedAttemptId: 'a3', expectedCommit: commitA });
  const moved = new Map([['ship-it', { goalId: 'ship-it', attemptId: 'a4', commit: commitB, requestedAt: '', summary: '' }]]);
  const stale = consumePendingActions(stateDir, { pendingApprovals: moved });
  assert.equal(stale.approvals.length, 0);
  assert.equal(stale.staleApprovals.length, 1);
  assert.equal(existsSync(join(stateDir, stateFiles.approvals, 'ship-it.json')), false, 'stale approvals are discarded');
  assert.equal(readEvents(stateDir, { kind: 'approval.stale' }).length, 1);

  requestApproval(stateDir, 'other-goal', 'b1', commitA);
  decideApproval(stateDir, 'other-goal', { decision: 'approve', expectedAttemptId: 'b1', expectedCommit: commitA });
  const applied = consumePendingActions(stateDir);
  assert.deepEqual(applied.approvals.map(item => [item.goalId, item.decision]), [['other-goal', 'approve']]);
  assert.equal(readEvents(stateDir, { kind: 'approval.decided', goalId: 'other-goal' })[0]?.outcome, 'approve');
}

function checkInvalidFiles(stateDir: string): void {
  mkdirSync(join(stateDir, stateFiles.retryRequests), { recursive: true });
  writeFileSync(join(stateDir, stateFiles.retryRequests, 'broken.json'), '{nope');
  writeFileSync(join(stateDir, stateFiles.retryRequests, 'Bad Name.json'), '{}');
  mkdirSync(join(stateDir, stateFiles.approvals), { recursive: true });
  writeFileSync(join(stateDir, stateFiles.approvals, 'mismatch.json'), JSON.stringify({ goalId: 'different', decision: 'approve', expectedAttemptId: 'a', expectedCommit: commitA, decidedAt: 'x' }));
  writeFileSync(join(stateDir, stateFiles.paused), 'not json');
  const result = consumePendingActions(stateDir);
  assert.equal(result.invalid.length, 4);
  assert.ok(result.paused, 'a malformed pause file keeps the engine paused');
  assert.ok(existsSync(join(stateDir, stateFiles.retryRequests, 'broken.json')), 'malformed files are left for inspection');
  assert.ok(existsSync(join(stateDir, stateFiles.approvals, 'mismatch.json')));
  assert.deepEqual(readdirSync(join(stateDir, stateFiles.retryRequests)).filter(name => name.endsWith('.claimed')), []);
}

function checkBoundaries(root: string): void {
  assert.throws(() => pauseEngine(join(root, 'missing')), /does not exist/);
  const stateDir = join(root, 'symlinked');
  mkdirSync(stateDir);
  mkdirSync(join(root, 'elsewhere'));
  symlinkSync(join(root, 'elsewhere'), join(stateDir, stateFiles.retryRequests));
  assert.throws(() => requestGoalRetry(stateDir, 'fix-login'), /directory/);
  assert.deepEqual(readdirSync(join(root, 'elsewhere')), [], 'no write follows a planted symlink');
}

export function validateActionsFixture(): void {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-actions-'));
  try {
    for (const [name, check] of [['pause', checkPauseDrain], ['retry', checkRetryAndDismiss], ['approvals', checkApprovals], ['invalid', checkInvalidFiles]] as const) {
      const stateDir = join(root, name);
      mkdirSync(stateDir);
      check(stateDir);
    }
    checkBoundaries(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  validateActionsFixture();
  console.log('PASS native actions');
}
