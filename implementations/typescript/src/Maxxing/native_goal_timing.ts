import { join } from 'node:path';
import type { Landing, LandingHistory } from './native_landings.ts';
import type { EventRecord } from './native_operator_state.ts';
import { verifiedLanding } from './native_scorecard.ts';
import type { StatusGoals } from './native_status.ts';

type Recovery = 'automatic' | 'assisted' | 'unknown';
type Sample = {
  goalId: string; contractHash: string; commit: string;
  entrySource: 'planner-admission' | 'markdown-observation' | null;
  queueToLandingMs: number | null; queueWaitMs: number | null;
  firstAttemptToLandingMs: number; activeMs: number; betweenAttemptsMs: number;
  firstFailedAttemptToLandingMs: number | null; firstFailureToLandingMs: number | null;
  recovery: Recovery | null;
};

function stats(durations: (number | null)[]) {
  const values = durations.filter(n => n !== null).sort((a, b) => a - b);
  const count = values.length;
  const middle = Math.floor(count / 2);
  return {
    count,
    meanMs: count ? values.reduce((sum, n) => sum + n, 0) / count : null,
    medianMs: count ? (values[middle] + values[Math.floor((count - 1) / 2)]) / 2 : null,
    p90Ms: count ? values[Math.ceil(count * 0.9) - 1] : null,
  };
}

const key = (id: string, hash: string) => `${id}\0${hash}`;
const time = (event: EventRecord) => Date.parse(event.ts);

function recoveryKind(controls: readonly EventRecord[], goal: string, start: number, end: number): Recovery {
  const during = controls.filter(e => time(e) >= start && time(e) <= end);
  if (during.some(e => e.goalId === goal && (e.kind === 'action.applied' || e.kind === 'approval.decided'))) return 'assisted';
  return during.some(e => !e.goalId || e.goalId === goal) ? 'unknown' : 'automatic';
}

function measure(landing: Landing, rows: readonly EventRecord[], controls: readonly EventRecord[], plannerGoal: boolean): Sample | undefined {
  const { goalId, contractHash, commit } = landing;
  const end = rows.findIndex(e => e.kind === 'goal.landed' && e.commit === commit && e.attemptId === landing.attemptId);
  if (!contractHash || end < 0) return;
  // A re-landing after rollback is a new episode, not a retry of the reversed work.
  const previous = rows.slice(0, end).findLastIndex(e => e.kind === 'goal.landed');
  const events = rows.slice(previous + 1, end + 1);
  const landed = time(rows[end]);
  const builds = new Set(events.filter(e => e.kind === 'attempt.phase' && e.summary === 'Attempt phase: building')
    .map(e => e.attemptId));
  let first: number | undefined, open: EventRecord | undefined;
  let failure: number | undefined, failedStart: number | undefined, activeMs = 0;
  let lastTime = -Infinity;
  for (const event of events) {
    // Baseline health checks also start attempts, but never enter the build phase.
    if (!event.attemptId || !builds.has(event.attemptId)) {
      if (event.kind === 'attempt.failed' || event.kind === 'goal.landed') return;
      continue;
    }
    const at = time(event);
    if (!Number.isFinite(at) || at < lastTime) return;
    lastTime = at;
    if (event.kind === 'attempt.started') {
      if (open || (first === undefined && previous < 0 && event.firstTry === false)) return;
      first ??= at;
      open = event;
      continue;
    }
    if (!open || event.attemptId !== open.attemptId) return;
    if (event.kind === 'attempt.failed' || event.kind === 'goal.landed') {
      if (event.kind === 'attempt.failed') {
        failedStart ??= time(open);
        failure ??= at;
      }
      activeMs += at - time(open);
      open = undefined;
    }
  }
  if (open || first === undefined) return;
  const admission = events.find(e => e.kind === 'proposal.admitted' && e.outcome === 'admitted');
  const entry = admission ?? (!plannerGoal ? events.find(e => e.kind === 'goal.queued' && e.category === 'markdown') : undefined);
  const queued = entry && time(entry) <= first ? time(entry) : null;
  return {
    goalId, contractHash, commit,
    entrySource: queued === null ? null : admission ? 'planner-admission' : 'markdown-observation',
    queueToLandingMs: queued === null ? null : landed - queued,
    queueWaitMs: queued === null ? null : first - queued,
    firstAttemptToLandingMs: landed - first, activeMs, betweenAttemptsMs: landed - first - activeMs,
    firstFailedAttemptToLandingMs: failedStart === undefined ? null : landed - failedStart,
    firstFailureToLandingMs: failure === undefined ? null : landed - failure,
    recovery: failure === undefined ? null : recoveryKind(controls, goalId, first, landed),
  };
}

export function goalTiming(stateDir: string, history: LandingHistory, events: readonly EventRecord[], goals: StatusGoals) {
  const samples: Sample[] = [];
  const missingEvidence: { goalId: string; commit: string; reason: string }[] = [];
  const byAttempt = Map.groupBy(events, e => e.attemptId);
  const byContract = Map.groupBy(events, e => e.goalId && e.contractHash ? key(e.goalId, e.contractHash) : undefined);
  const controls = events.filter(e => ['action.applied', 'approval.decided', 'engine.paused', 'engine.draining',
    'goal.parked', 'goal.escalated', 'rollback.applied'].includes(e.kind));
  const admitted = new Set(goals.goals.filter(g => g.source === join(stateDir, 'admitted.json'))
    .flatMap(g => g.contractHashes.map(hash => key(g.id, hash))));
  const retained = new Set<string>();
  for (const landing of history.landings) {
    const { goalId, contractHash, attemptId, commit } = landing;
    const miss = (reason: string) => missingEvidence.push({ goalId, commit, reason });
    if (!contractHash) { miss('missing trailers'); continue; }
    const id = key(goalId, contractHash);
    if (retained.has(id)) continue;
    retained.add(id);
    if (!attemptId) { miss('missing trailers'); continue; }
    try {
      if (!landing.files.length || !verifiedLanding(stateDir, landing, byAttempt.get(attemptId) ?? [])) {
        miss('incomplete verification');
        continue;
      }
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('Invalid native contract:')) throw error;
      miss('malformed receipt');
      continue;
    }
    const sample = measure(landing, byContract.get(id) ?? [], controls, admitted.has(id));
    if (!sample) { miss('incomplete or unordered attempts'); continue; }
    if (!sample.entrySource) miss('unknown queue entry');
    samples.push(sample);
  }
  const dismissed = new Set<string>();
  for (const event of controls) {
    if (event.kind !== 'action.applied' || !event.goalId) continue;
    if (event.category === 'dismiss') dismissed.add(event.goalId);
    if (event.category === 'retry') dismissed.delete(event.goalId);
  }
  const unfinished = goals.goals.filter(g => !dismissed.has(g.id) && !g.contractHashes.some(hash => retained.has(key(g.id, hash))))
    .map(g => g.id);
  const recovery = (kind: Recovery) => stats(samples.filter(s => s.recovery === kind).map(s => s.firstFailureToLandingMs));
  return {
    samples, unfinished, missingEvidence, historyTruncated: history.truncated,
    intervals: {
      queueToLanding: stats(samples.map(s => s.queueToLandingMs)),
      firstAttemptToLanding: stats(samples.map(s => s.firstAttemptToLandingMs)),
      firstFailedAttemptToLanding: stats(samples.map(s => s.firstFailedAttemptToLandingMs)),
      firstFailureToLanding: stats(samples.map(s => s.firstFailureToLandingMs)),
      automaticRecovery: recovery('automatic'), assistedRecovery: recovery('assisted'), unknownRecovery: recovery('unknown'),
      queueWait: stats(samples.map(s => s.queueWaitMs)), active: stats(samples.map(s => s.activeMs)),
      betweenAttempts: stats(samples.map(s => s.betweenAttemptsMs)),
    },
  };
}

export type GoalTiming = ReturnType<typeof goalTiming>;

export function timingMarkdown(report: GoalTiming): string[] {
  const labels: Record<keyof GoalTiming['intervals'], string> = {
    queueToLanding: 'Queue entry to landing', firstAttemptToLanding: 'First build to landing',
    firstFailedAttemptToLanding: 'First failed build start to landing', firstFailureToLanding: 'First failure to landing',
    automaticRecovery: 'Automatic recovery', assistedRecovery: 'Assisted recovery', unknownRecovery: 'Recovery (unknown assistance)',
    queueWait: 'Queue wait', active: 'Active attempts', betweenAttempts: 'Between attempts',
  };
  const format = (ms: number | null) => {
    if (ms === null) return 'unknown';
    if (ms < 1000) return `${Math.round(ms)} ms`;
    const seconds = Math.round(ms / 1000);
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  };
  const lines = ['## Goal timing', '', 'Wall time to verified local landing. Queue entry is planner admission or first Markdown observation.',
    '', '| Interval | Count | Mean | Median | p90 |', '| --- | ---: | ---: | ---: | ---: |'];
  for (const name of Object.keys(labels) as (keyof typeof labels)[]) {
    const { count, meanMs, medianMs, p90Ms } = report.intervals[name];
    lines.push(`| ${labels[name]} | ${count} | ${format(meanMs)} | ${format(medianMs)} | ${format(p90Ms)} |`);
  }
  const unknownEntry = report.samples.filter(s => s.entrySource === null).length;
  lines.push('', `Unfinished goals in the supplied queue and admissions: ${report.unfinished.length}. ` +
    `Excluded landings: ${report.missingEvidence.length - unknownEntry}. Timed without queue entry: ${unknownEntry}.` +
    (report.historyTruncated ? ' Git history is truncated.' : ''), '');
  return lines;
}
