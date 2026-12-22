import { createHash } from 'node:crypto';
import { join } from 'node:path';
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
export type ImprovementReport = { proposals: ImprovementProposal[] };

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
    if (['action.applied', 'engine.paused', 'engine.draining', 'rollback.applied', 'approval.decided', 'approval.stale'].includes(kind)) {
      pending.clear();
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
  if (!cases || cases.size < 2) return;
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
  return [
    '---', `id: ${id}`, `title: ${title}`, '---', '',
    `# ${title}`, '',
    `Failure signature \`${group.signature}\` (category \`${group.category}\`) occurred ${group.occurrences} times across ${goals.length} goals: ${goals.join(', ')}.`, '',
    ...(group.reason ? [`Latest recorded reason: ${group.reason.replace(/\s+/g, ' ').slice(0, 300)}`, ''] : []),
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
      const count = typeof value.count === 'number' && Number.isFinite(value.count) && value.count >= 1 ? Math.floor(value.count) : 1;
      const category = classifyFailure(value.reason);
      const signature = failureSignature(category, value.reason);
      // Parking counters summarize failed runs, not additional candidate attempts.
      const additional = groups.get(signature)?.goals.has(goal) ? 0 : count;
      note(goal, signature, category, additional, undefined, value.reason);
    }
  }

  const trials = replayRetries(attempts.size ? readEvidenceJournal(stateDir) ?? [] : [], attempts);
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
  return { proposals };
}

export function formatImprovements(report: ImprovementReport): string {
  if (!report.proposals.length) return 'No recurring cross-goal failure signatures found.';
  return ['Improvement proposals (read-only; save a draft to .maxxing/goals/ to schedule it):', '',
    ...report.proposals.flatMap(proposal => [
      `## ${proposal.id}: ${proposal.category} (${proposal.goals.length} goals, ${proposal.occurrences} occurrences)`,
      `goals: ${proposal.goals.join(', ')}`, '', `Draft: .maxxing/goals/${proposal.id}.md`, '', proposal.markdownDraft]),
  ].join('\n');
}

export function formatImprovementsJson(report: ImprovementReport): string {
  return JSON.stringify(report, null, 2);
}
