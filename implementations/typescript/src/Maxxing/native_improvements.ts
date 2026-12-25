import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { sanitizeSummary } from './native_events.ts';
import { classifyFailure, failureSignature } from './native_failures.ts';
import { isRecord, readEvidenceJournal, readJsonFile, type EventRecord } from './native_operator_state.ts';

type RetryReplay = {
  discoveryGoal: string; repeated: number; changed: number; successesAtRisk: number; unscored: number;
  recommendation: 'investigate' | 'keep-retries' | 'insufficient-evidence';
};

export type ImprovementProposal = {
  id: string; signature: string; category: string; goals: string[]; occurrences: number;
  evidencePaths: string[]; markdownDraft: string; retryReplay?: RetryReplay;
};
export type PreventionOutcome = 'pending' | 'recovered' | 'failed-again' | 'interrupted';
export type PreventionTask = {
  id: string; failureClass: string; question: string; comparison: string; disproof: string; outcome?: PreventionOutcome;
};

const outcomeNotes: Record<PreventionOutcome, string> = {
  pending: 'No outcome has been observed after the guided retry yet; treat its usefulness as unknown.',
  recovered: 'The guided retry on the same contract then succeeded; this is assisted progress, not proof of unassisted recovery.',
  'failed-again': 'The guided retry on the same contract then failed again, so the guidance did not resolve the condition.',
  interrupted: 'Unrelated activity intervened after the guided retry, so its outcome is ambiguous and should not be credited.',
};
export type ImprovementReport = { proposals: ImprovementProposal[]; admission?: AdmissionReport; preventionTasks?: PreventionTask[] };

const preventionClasses = new Set<string>([
  'provider-outage', 'rate-limit', 'network', 'budget-exhausted', 'interrupted', 'fenced', 'superseded', 'unverified-base',
  'check-failed', 'review-rejected', 'review-invalid', 'health-failed', 'protected-path', 'no-change', 'hung', 'livelock',
  'timeout', 'rebase-conflict', 'patch-failed', 'oscillation', 'operator-rejected', 'landed-reversal',
]);
const maxPreventionTasks = 32;

function preventionTask(goalId: string, attemptId: string, contractHash: string, failureClass: string,
  outcome: PreventionOutcome = 'pending'): PreventionTask {
  const id = `prevent-${createHash('sha256').update(JSON.stringify([goalId, attemptId, contractHash])).digest('hex').slice(0, 16)}`;
  return {
    id, failureClass, outcome,
    question: `Which condition behind the ${failureClass} failure made a guided operator retry necessary, and what small change would let the next such attempt succeed without guidance?`,
    comparison: `Control: compare later ${failureClass} failures that recovered without guidance against this guided rescue, holding the goal contract fixed, to find what differed. Observed after retry: ${outcomeNotes[outcome]}`,
    disproof: `Disproved by a counterexample: a later attempt in the ${failureClass} class that succeeds unassisted without the proposed change, or one that still fails with it. An assisted success alone proves nothing about prevention.`,
  };
}

// Derived on read from ordered events; only an unambiguous failed attempt followed by a guided retry yields a task.
// The task records what the journal shows after that retry: same-contract success, failure, or interruption.
export function derivePreventionTasks(stateDir: string): PreventionTask[] {
  let events: EventRecord[] | undefined;
  try {
    events = readEvidenceJournal(stateDir);
  } catch {
    return [];
  }
  if (!events) return [];
  const startCounts = new Map<string, number>();
  for (const { kind, attemptId } of events) {
    if (kind === 'attempt.started' && attemptId) startCounts.set(attemptId, (startCounts.get(attemptId) ?? 0) + 1);
  }
  const started = new Map<string, EventRecord>();
  const failed = new Map<string, { attemptId: string; contractHash: string; failureClass: string }>();
  const tasks = new Map<string, PreventionTask>();
  const following = new Map<string, { task: PreventionTask; goalId: string; contractHash: string; attemptId?: string }>();
  const settle = (goalId: string, outcome: PreventionOutcome): void => {
    const watch = following.get(goalId);
    if (!watch) return;
    following.delete(goalId);
    const { id, failureClass } = watch.task;
    const base = preventionTask('', '', '', failureClass, outcome);
    if (tasks.get(id) === watch.task) tasks.set(id, { ...watch.task, outcome, comparison: base.comparison });
  };
  for (const event of events) {
    const { kind, goalId, attemptId, contractHash } = event;
    if (kind === 'engine.started') {
      started.clear();
      // A restart before the guided attempt dispatches leaves attribution pending; only an active attempt is interrupted.
      for (const [watchedGoal, watch] of [...following]) if (watch.attemptId) settle(watchedGoal, 'interrupted');
      continue;
    }
    if (!goalId) continue;
    if (kind === 'attempt.started') {
      const watch = following.get(goalId);
      if (watch) {
        if (!watch.attemptId && attemptId && contractHash === watch.contractHash) watch.attemptId = attemptId;
        else settle(goalId, 'interrupted');
      }
      started.set(goalId, event);
      failed.delete(goalId);
    } else if (kind === 'attempt.failed' || kind === 'attempt.succeeded') {
      const watch = following.get(goalId);
      if (watch) {
        const matches = watch.attemptId !== undefined && attemptId === watch.attemptId && contractHash === watch.contractHash;
        settle(goalId, !matches ? 'interrupted' : kind === 'attempt.succeeded' ? 'recovered' : 'failed-again');
      }
      const start = started.get(goalId);
      started.delete(goalId);
      failed.delete(goalId);
      if (kind === 'attempt.failed' && attemptId && contractHash && start?.attemptId === attemptId &&
          start.contractHash === contractHash && startCounts.get(attemptId) === 1 &&
          typeof event.category === 'string' && preventionClasses.has(event.category)) {
        failed.set(goalId, { attemptId, contractHash, failureClass: event.category });
      }
    } else if (kind === 'action.applied' || kind === 'approval.decided' || kind === 'approval.stale' || kind === 'rollback.applied') {
      settle(goalId, 'interrupted');
      const prior = failed.get(goalId);
      failed.delete(goalId);
      if (prior && kind === 'action.applied' && event.category === 'retry' && event.summary === 'Retry requested with guidance') {
        const task = preventionTask(goalId, prior.attemptId, prior.contractHash, prior.failureClass);
        tasks.delete(task.id);
        tasks.set(task.id, task);
        following.set(goalId, { task, goalId, contractHash: prior.contractHash });
      }
    }
  }
  return [...tasks.values()].reverse().slice(0, maxPreventionTasks);
}

/*
 * Admission replay (offline, read-only). Producer contract for `admission-waits.json`: a JSON array of CLOSED
 * wait intervals {id,goal,start,end,ready,blockers,shadow,fresh}; times in ms, [start,end). `shadow` is the
 * resource policy's decision vocabulary (admit | wait | observe). `fresh` is true only for capacity evidence
 * measured for that interval. Only the engine's private worker may produce observations: it should log one
 * sample {id,goal,at,ready,blockers,shadow,fresh} per change, with `id` a stable ready-episode id, and an
 * operator may convert them with closeAdmissionWaits() (open tails are never scored). Screens, raw logs and
 * provider text are not valid sources, and this report never edits policy. Nothing here measures capacity.
 */
export type AdmissionRow = {
  id: string; goal: string; start: number; end: number; ready: boolean; blockers: string[];
  shadow: 'admit' | 'wait' | 'observe'; fresh: boolean;
};
export type AdmissionSample = Omit<AdmissionRow, 'start' | 'end'> & { at: number };
export type AdmissionReport = {
  avoidableMs: number; suggestion: 'review-policy' | 'measure-capacity' | 'none';
  uncertainMs: number; excludedMs: number;
  total: number; accepted: number; invalid: number; duplicates: number; conflicting: number; truncated: number;
  why: string; test: string; disprove: string;
};

const maxAdmissionRows = 5000;
const maxTime = 8.64e15;
type Span = [number, number];

function validTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maxTime;
}

function validCommon(value: Record<string, unknown>) {
  const { id, goal, ready, blockers, shadow, fresh } = value;
  if (typeof id !== 'string' || !id || id.length > 256 || typeof goal !== 'string' || !goal || goal.length > 256) return;
  if (typeof ready !== 'boolean' || typeof fresh !== 'boolean') return;
  if (shadow !== 'admit' && shadow !== 'wait' && shadow !== 'observe') return;
  if (!Array.isArray(blockers) || blockers.length > 16 || blockers.some(item => typeof item !== 'string' || !item || item.length > 64)) return;
  return { id, goal, ready, fresh, shadow, blockers: [...new Set(blockers as string[])].sort() };
}

function mergeSpans(spans: Span[]): Span[] {
  const merged: Span[] = [];
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function subtractSpans(from: Span[], remove: Span[]): Span[] {
  const result: Span[] = [];
  for (const [start, end] of from) {
    let cursor = start;
    for (const [rs, re] of remove) {
      if (re <= cursor || rs >= end) continue;
      if (rs > cursor) result.push([cursor, rs]);
      cursor = Math.max(cursor, re);
    }
    if (cursor < end) result.push([cursor, end]);
  }
  return result;
}

const spanTotal = (spans: Span[]) => spans.reduce((sum, [start, end]) => sum + end - start, 0);

export function analyzeAdmission(rows: unknown): AdmissionReport {
  const input: unknown[] = Array.isArray(rows) ? rows : [];
  const bounded = input.slice(0, maxAdmissionRows);
  let invalid = 0;
  let duplicates = 0;
  const accepted = new Map<string, { key: string; row: ReturnType<typeof validCommon> & {}; span: Span }>();
  const conflicted = new Set<string>();
  for (const value of bounded) {
    const common = isRecord(value) ? validCommon(value) : undefined;
    if (!isRecord(value) || !common || !validTime(value.start) || !validTime(value.end) || value.end <= value.start) {
      invalid++;
      continue;
    }
    const key = JSON.stringify([common.goal, value.start, value.end, common.ready, common.blockers, common.shadow, common.fresh]);
    if (conflicted.has(common.id)) continue;
    const prior = accepted.get(common.id);
    if (!prior) accepted.set(common.id, { key, row: common, span: [value.start, value.end] });
    else if (prior.key === key) duplicates++;
    else {
      accepted.delete(common.id);
      conflicted.add(common.id);
    }
  }

  const candidates = new Map<string, Span[]>();
  const others = new Map<string, Span[]>();
  const uncertain: Span[] = [];
  for (const { row, span } of accepted.values()) {
    const soleCount = row.ready && row.blockers.length === 1 && row.blockers[0] === 'call-count';
    const target = soleCount && row.fresh && row.shadow === 'admit' ? candidates : others;
    if (soleCount && (!row.fresh || row.shadow === 'observe')) uncertain.push(span);
    const list = target.get(row.goal) ?? [];
    list.push(span);
    target.set(row.goal, list);
  }
  const credited: Span[] = [];
  let candidateTotal = 0;
  for (const [goal, spans] of candidates) {
    const merged = mergeSpans(spans);
    candidateTotal += spanTotal(merged);
    credited.push(...subtractSpans(merged, mergeSpans(others.get(goal) ?? [])));
  }
  const avoidableMs = spanTotal(mergeSpans(credited));
  const uncertainMs = spanTotal(mergeSpans(uncertain));
  const suggestion = avoidableMs > 0 ? 'review-policy' : uncertain.length ? 'measure-capacity' : 'none';
  return {
    avoidableMs, suggestion, uncertainMs, excludedMs: Math.max(0, candidateTotal - avoidableMs),
    total: input.length, accepted: accepted.size, invalid, duplicates, conflicting: conflicted.size,
    truncated: Math.max(0, input.length - bounded.length),
    why: suggestion === 'review-policy'
      ? 'Ready work was stopped only by the fixed call count while a fresh resource-only decision would have admitted it.'
      : suggestion === 'measure-capacity'
        ? 'A sole call-count stop lacks fresh admit evidence; capacity is unmeasured, so nothing is claimed avoidable.'
        : 'No ready work stopped solely by the call count with usable evidence.',
    test: 'Replay later verified landings against the avoidable windows; the policy is supported only if admitted work in those windows would have landed with independent verification.',
    disprove: 'Overlapping holds, permissions, machine or provider limits, no verified landings in the windows, or fresh capacity evidence showing the host could not have admitted the work.',
  };
}

export function closeAdmissionWaits(samples: unknown): AdmissionRow[] {
  const input: unknown[] = Array.isArray(samples) ? samples.slice(0, maxAdmissionRows) : [];
  type Open = { start: number; cause: string; common: NonNullable<ReturnType<typeof validCommon>> };
  const state = new Map<string, { goal: string; last: number; lastKey: string; open?: Open; rows: Omit<AdmissionRow, 'id'>[] }>();
  const unknown = new Set<string>();
  for (const value of input) {
    const common = isRecord(value) ? validCommon(value) : undefined;
    if (!isRecord(value) || !common || !validTime(value.at)) {
      if (isRecord(value) && typeof value.id === 'string') unknown.add(value.id);
      continue;
    }
    if (unknown.has(common.id)) continue;
    const at = value.at;
    const key = JSON.stringify([common.goal, common.ready, common.blockers, common.shadow, common.fresh]);
    const entry = state.get(common.id);
    if (!entry) {
      state.set(common.id, { goal: common.goal, last: at, lastKey: key, rows: [],
        open: common.ready ? { start: at, cause: key, common } : undefined });
      continue;
    }
    if (entry.goal !== common.goal || at < entry.last || (at === entry.last && key !== entry.lastKey)) {
      unknown.add(common.id);
      continue;
    }
    if (at === entry.last) continue;
    entry.last = at;
    entry.lastKey = key;
    if (entry.open && entry.open.cause === key) continue;
    if (entry.open) {
      const { common: c, start } = entry.open;
      entry.rows.push({ goal: c.goal, start, end: at, ready: true, blockers: c.blockers, shadow: c.shadow, fresh: c.fresh });
    }
    entry.open = common.ready ? { start: at, cause: key, common } : undefined;
  }
  const result: AdmissionRow[] = [];
  for (const [id, entry] of state) {
    if (unknown.has(id)) continue;
    const digest = createHash('sha256').update(id).digest('hex').slice(0, 16);
    entry.rows.forEach((row, index) => result.push({ id: `${digest}-${index}`, ...row }));
  }
  return result;
}

type Failure = {
  goal: string; contract: string; signature: string; category: string;
  next?: { attempt: string; outcome: 'succeeded' | 'failed' };
};
type RetryResult = 'repeated' | 'changed' | 'successesAtRisk' | 'unscored';

function replayRetries(events: readonly EventRecord[], failures: ReadonlyMap<string, Failure>) {
  const trials = new Map<string, Map<string, RetryResult>>();
  const pending = new Map<string, Failure>();
  const started = new Map<string, EventRecord>();
  for (const event of events) {
    const { goalId, contractHash, attemptId, kind } = event;
    if (['engine.paused', 'engine.draining'].includes(kind)) {
      pending.clear();
      started.clear();
      continue;
    }
    if (['action.applied', 'rollback.applied', 'approval.decided', 'approval.stale'].includes(kind)) {
      if (goalId) pending.delete(goalId);
      else pending.clear();
      continue;
    }
    if (kind === 'engine.started') {
      pending.clear();
      started.clear();
      continue;
    }
    if (!goalId) continue;
    if (kind === 'goal.parked' || kind === 'goal.escalated') pending.delete(goalId);
    if (kind === 'attempt.started') {
      if (pending.get(goalId)?.next?.attempt !== attemptId) pending.delete(goalId);
      started.set(goalId, event);
      continue;
    }
    if (kind !== 'attempt.failed' && kind !== 'attempt.succeeded') continue;
    const previous = pending.get(goalId);
    const start = started.get(goalId);
    pending.delete(goalId);
    started.delete(goalId);
    if (!attemptId || !contractHash || start?.attemptId !== attemptId || start.contractHash !== contractHash) continue;
    const row = failures.get(attemptId);
    const failed = kind === 'attempt.failed' && row?.contract === contractHash &&
      row.goal === goalId && row.category === event.category ? row : undefined;
    if (previous?.next?.attempt === attemptId && previous.contract === contractHash && kind === `attempt.${previous.next.outcome}`) {
      const cases = trials.get(previous.signature);
      if (kind === 'attempt.succeeded') cases?.set(goalId, 'successesAtRisk');
      else if (failed) cases?.set(goalId, failed.signature === previous.signature ? 'repeated' : 'changed');
    }
    if (!failed) continue;
    // Freeze one decision per goal before observing its next attempt.
    const cases = trials.get(failed.signature) ?? new Map<string, RetryResult>();
    if (cases.has(goalId)) continue;
    cases.set(goalId, 'unscored');
    trials.set(failed.signature, cases);
    if (cases.size > 1 && failed.next) pending.set(goalId, failed);
  }
  return trials;
}

function summarizeReplay(cases: ReadonlyMap<string, RetryResult> | undefined, goalCount: number): RetryReplay | undefined {
  // A lone scorable goal still reports the other goals as unscored.
  if (!cases || cases.size < 1 || goalCount < 2) return;
  const [discoveryGoal] = cases.keys();
  const result: RetryReplay = { discoveryGoal, repeated: 0, changed: 0, successesAtRisk: 0,
    unscored: goalCount - cases.size, recommendation: 'insufficient-evidence' };
  for (const [goal, outcome] of cases) if (goal !== discoveryGoal) result[outcome]++;
  if (result.successesAtRisk) result.recommendation = 'keep-retries';
  else if (result.repeated && !result.changed && !result.unscored) result.recommendation = 'investigate';
  return result;
}

type Group = { signature: string; category: string; goals: Set<string>; occurrences: number; evidence: Set<string>; reason?: string };

function draft(id: string, group: Group, goals: string[], evidencePaths: string[], replay?: RetryReplay): string {
  const title = `Eliminate recurring ${group.category} failure`;
  const safeReason = group.reason ? sanitizeSummary(group.reason) : '';
  return [
    '---', `id: ${id}`, `title: ${title}`, '---', '',
    `# ${title}`, '',
    `Failure signature \`${group.signature}\` (category \`${group.category}\`) occurred ${group.occurrences} times across ${goals.length} goals: ${goals.join(', ')}.`, '',
    ...(safeReason ? [`Latest recorded reason: ${safeReason}`, ''] : []),
    '## Evidence', '',
    ...(evidencePaths.length ? evidencePaths.map(path => `- \`${path}\``) : ['- No attempt evidence recorded.']), '',
    ...(replay ? ['## Retry replay', '',
      `Would skipping the next retry have avoided a repeated failure? Discovery goal: ${replay.discoveryGoal}. Later goals: ${replay.repeated} repeated the failure, ${replay.changed} failed differently, ${replay.successesAtRisk} succeeded, ${replay.unscored} unscored.`,
      replay.recommendation === 'keep-retries' ? 'Keep retries. Skipping would have suppressed a recorded success.' :
        replay.recommendation === 'investigate' ? 'Investigate the repeated failure before changing policy.' : 'Insufficient evidence to change retry policy.',
      'Billed USD: unknown. No policy change or provider call made.', ''] : []),
    '## Acceptance', '',
    '- Identify the shared root cause and fix it in code rather than documenting a workaround.',
    '- Add an executable guardrail (a deterministic fixture check or lint) that fails if the pattern recurs.',
    '- Keep any prose rule brief and only as a pointer to the executable guardrail.', '',
  ].join('\n');
}

export function findImprovementProposals(stateDir: string): ImprovementReport {
  const groups = new Map<string, Group>();
  const note = (goal: string, signature: string, category: string, count: number, attempt?: string, reason?: string) => {
    let group = groups.get(signature);
    if (!group) groups.set(signature, group = { signature, category, goals: new Set(), occurrences: 0, evidence: new Set() });
    group.goals.add(goal);
    group.occurrences += count;
    if (attempt && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(attempt)) group.evidence.add(`evidence/${attempt}`);
    if (reason) group.reason = reason;
  };

  const attempts = new Map<string, Failure>();
  const ambiguous = new Set<string>();
  const history = readJsonFile(join(stateDir, 'attempt-history.json'));
  if (isRecord(history)) {
    for (const [contract, entry] of Object.entries(history)) {
      if (!isRecord(entry) || typeof entry.goalId !== 'string' || !isRecord(entry.history) || !Array.isArray(entry.history.attempts)) continue;
      const diagnostic = typeof entry.history.diagnostic === 'string' ? entry.history.diagnostic : '';
      for (const [index, row] of entry.history.attempts.entries()) {
        if (!isRecord(row) || row.outcome !== 'failed' || typeof row.category !== 'string') continue;
        const signature = typeof row.signature === 'string' && row.signature ? row.signature : failureSignature(row.category, diagnostic);
        const next = entry.history.attempts[index + 1];
        if (typeof row.attempt === 'string' && (row.signature === undefined || row.signature === '' || row.signature === signature)) {
          // An ambiguous attempt ID cannot be replayed reliably; keep counting it but exclude it from replay.
          if (ambiguous.has(row.attempt) || attempts.has(row.attempt)) {
            ambiguous.add(row.attempt);
            attempts.delete(row.attempt);
          } else attempts.set(row.attempt, { goal: entry.goalId, contract, signature, category: row.category,
            next: isRecord(next) && typeof next.attempt === 'string' && (next.outcome === 'succeeded' || next.outcome === 'failed')
              ? { attempt: next.attempt, outcome: next.outcome } : undefined });
        }
        note(entry.goalId, signature, row.category, 1, typeof row.attempt === 'string' ? row.attempt : undefined, diagnostic || undefined);
      }
    }
  }

  const failures = readJsonFile(join(stateDir, 'failures.json'));
  if (isRecord(failures)) {
    for (const [goal, value] of Object.entries(failures)) {
      if (!isRecord(value) || typeof value.reason !== 'string' || !value.reason) continue;
      // A missing count keeps one observation; a present but non-positive or non-integer count is unreliable.
      if (value.count !== undefined && !(typeof value.count === 'number' && Number.isSafeInteger(value.count) && value.count > 0)) continue;
      const count = typeof value.count === 'number' ? value.count : 1;
      const category = classifyFailure(value.reason);
      const signature = failureSignature(category, value.reason);
      // Parking counters summarize failed runs, not additional candidate attempts.
      const additional = groups.get(signature)?.goals.has(goal) ? 0 : count;
      note(goal, signature, category, additional, undefined, value.reason);
    }
  }

  const trials = replayRetries(readEvidenceJournal(stateDir) ?? [], attempts);
  const byId = new Map<string, ImprovementProposal>();
  for (const group of groups.values()) {
    if (group.goals.size < 2) continue;
    const id = `improve-${createHash('sha256').update(group.signature).digest('hex').slice(0, 8)}`;
    if (byId.has(id)) continue;
    const goals = [...group.goals].sort();
    const evidencePaths = [...group.evidence].sort().slice(0, 5);
    const retryReplay = summarizeReplay(trials.get(group.signature), goals.length);
    byId.set(id, { id, signature: group.signature, category: group.category, goals, occurrences: group.occurrences,
      evidencePaths, markdownDraft: draft(id, group, goals, evidencePaths, retryReplay), ...(retryReplay && { retryReplay }) });
  }
  const proposals = [...byId.values()].sort((a, b) =>
    b.goals.length - a.goals.length || b.occurrences - a.occurrences || a.id.localeCompare(b.id));
  const admission = readAdmission(stateDir);
  const preventionTasks = derivePreventionTasks(stateDir);
  return { proposals, ...(admission && { admission }), ...(preventionTasks.length > 0 && { preventionTasks }) };
}

function readAdmission(stateDir: string): AdmissionReport | undefined {
  let rows: unknown;
  try {
    rows = readJsonFile(join(stateDir, 'admission-waits.json'));
  } catch {
    return;
  }
  if (!Array.isArray(rows) || !rows.length) return;
  return analyzeAdmission(rows);
}

export function formatImprovements(report: ImprovementReport): string {
  const admission = report.admission ? formatAdmission(report.admission) : [];
  const prevention = report.preventionTasks?.length ? formatPrevention(report.preventionTasks) : [];
  const extra = [...(admission.length ? ['', ...admission] : []), ...(prevention.length ? ['', ...prevention] : [])];
  if (!report.proposals.length) return ['No recurring cross-goal failure signatures found.', ...extra].join('\n');
  return ['Improvement proposals (read-only; save a draft to .maxxing/goals/ to schedule it):', '',
    ...report.proposals.flatMap(proposal => [
      `## ${proposal.id}: ${proposal.category} (${proposal.goals.length} goals, ${proposal.occurrences} occurrences)`,
      `goals: ${proposal.goals.join(', ')}`, '', `Draft: .maxxing/goals/${proposal.id}.md`, '', proposal.markdownDraft]),
    ...extra,
  ].join('\n');
}

function formatPrevention(tasks: readonly PreventionTask[]): string[] {
  return ['## Prevention research tasks (evidence only; no admission, retry or permission change)', '',
    ...tasks.flatMap(task => [`### ${task.id}: ${task.failureClass}`, `question: ${task.question}`,
      `comparison: ${task.comparison}`, `disproof: ${task.disproof}`, ''])].slice(0, -1);
}

function formatAdmission(report: AdmissionReport): string[] {
  return ['## Admission (replay only; no policy change made)', '',
    `recommendation: ${report.suggestion}`,
    `potential avoidable wait: ${report.avoidableMs} ms (opportunity in replay, not a claim that work would have landed)`,
    `unconfirmed sole-call-count wait: ${report.uncertainMs} ms; excluded simultaneous-constraint time: ${report.excludedMs} ms`,
    `coverage: ${report.accepted} of ${report.total} rows accepted; ${report.invalid} invalid, ${report.duplicates} duplicate, ${report.conflicting} conflicting, ${report.truncated} beyond bound`,
    `why: ${report.why}`, `test: ${report.test}`, `disproved if: ${report.disprove}`];
}

export function formatImprovementsJson(report: ImprovementReport): string {
  return JSON.stringify(report, null, 2);
}
