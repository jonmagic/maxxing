import { join } from 'node:path';
import { parseJson } from './native_contracts.ts';
import { readLocalState } from './native_events.ts';
import { evidenceDirectory } from './native_failures.ts';
import type { Landing, LandingHistory } from './native_landings.ts';
import { isCommitId, isGoalId, isRecord, readEvidenceJournal, readTextFile, type EventRecord } from './native_operator_state.ts';
import { reviewVerdict } from './native_review.ts';
import type { TargetSettings } from './native_target.ts';

export type Scorecard = Readonly<{
  from: string; until: string; attempts: number; failedAttempts: number;
  verifiedOutcomes: number; unverifiedOutcomes: number;
  billedUsd: number | null; verifiedPerUsd: number | null;
}>;

function requireCard(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(`Invalid scorecard: ${detail}`);
}

export function scorecardEvents(stateDir: string): EventRecord[] {
  const events = readEvidenceJournal(stateDir);
  requireCard(events, 'missing event journal');
  return events;
}

function passed(folder: string, name: string, kind: 'check' | 'health', commands?: TargetSettings['checks']) {
  const raw = readLocalState(join(folder, name));
  if (!raw) return false;
  const doc = parseJson(raw);
  return isRecord(doc) && Array.isArray(doc.results) && doc.results.length > 0 &&
    (!commands || doc.results.length === commands.length) &&
    doc.results.every((r, i) => isRecord(r) && r.passed === true && r.termination === 'exit' && r.exitCode === 0 && r.signal === null &&
      (!commands || (r.kind === kind && JSON.stringify(r.args) === JSON.stringify(commands[i]))));
}

type EvidenceIdentity = Pick<Landing, 'goalId' | 'contractHash' | 'attemptId' | 'commit'>;

export function verifiedLanding(stateDir: string, landing: EvidenceIdentity, events: readonly EventRecord[], settings?: TargetSettings) {
  const { attemptId, contractHash, goalId, commit } = landing;
  if (!attemptId || !contractHash) return false;
  const chain = events.filter(e => ['attempt.started', 'check.finished', 'review.finished', 'health.finished',
    'attempt.failed', 'attempt.succeeded', 'goal.landed'].includes(e.kind));
  if (chain.length !== 6 || chain.some(e => e.attemptId !== attemptId || e.contractHash !== contractHash || e.goalId !== goalId) ||
      chain[0].kind !== 'attempt.started' ||
      chain[1].kind !== 'check.finished' || chain[1].outcome !== 'passed' ||
      chain[2].kind !== 'review.finished' || chain[2].outcome !== 'approved' ||
      chain[3].kind !== 'health.finished' || chain[3].outcome !== 'passed' ||
      chain[4].kind !== 'attempt.succeeded' || chain[4].outcome !== 'succeeded' || chain[4].commit !== commit ||
      chain[5].kind !== 'goal.landed' || chain[5].outcome !== 'landed' || chain[5].commit !== commit) return false;
  const folder = evidenceDirectory(stateDir, attemptId);
  if (!folder || !passed(folder, 'gate.json', 'check', settings?.checks) || !passed(folder, 'health.json', 'health', settings?.health)) return false;
  const review = readLocalState(join(folder, 'review-retry.json')) ?? readLocalState(join(folder, 'review.json'));
  return review !== undefined && reviewVerdict(review).approved;
}

function utc(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value.replace(/(:\d\d)Z$/, '$1.000Z');
}

function collectAttempts(events: readonly EventRecord[], start: number, end: number) {
  const attempts = new Map<string, EventRecord[]>();
  let splitAttempt = false, failedAttempts = 0;
  // The queue is serial. Legacy planner completions, baseline health and
  // post-failure triage can lack an attempt ID.
  let current: EventRecord | undefined;
  for (const e of events) {
    const time = Date.parse(e.ts);
    const inside = time >= start && time < end;
    if (e.kind === 'engine.started') current = undefined;
    if (e.kind === 'attempt.started') {
      current = e;
      if (!inside) continue;
      requireCard(e.attemptId && !attempts.has(e.attemptId), 'missing or duplicate attempt ID');
      attempts.set(e.attemptId, [e]);
      continue;
    }
    if (!/^(attempt\.|check\.|review\.|health\.|goal\.landed$|plan\.finished$|triage\.)/.test(e.kind)) continue;
    const implicit = e.kind === 'plan.finished' ? current?.goalId === 'planner' :
      (e.kind === 'health.finished' || e.kind.startsWith('triage.')) && current &&
      e.goalId === current.goalId && e.contractHash === current.contractHash;
    const id = e.attemptId ?? (implicit ? current?.attemptId : undefined);
    const rows = id ? attempts.get(id) : undefined;
    if (e.kind === 'plan.finished') {
      if (inside && (current?.goalId !== 'planner' || current.attemptId !== id ||
          (e.attemptId && (e.goalId !== 'planner' || e.contractHash !== current.contractHash)))) splitAttempt = true;
      current = undefined;
    }
    if (inside !== (rows !== undefined)) splitAttempt = true;
    if (!inside) continue;
    rows?.push(e);
    if (e.kind === 'attempt.failed' || (e.kind === 'plan.finished' && e.outcome === 'failed')) failedAttempts++;
  }
  const closed = [...attempts.values()].every(rows => rows.some(e => e.kind === 'attempt.failed' ||
    e.kind === 'goal.landed' || e.kind === 'plan.finished' || (e.kind === 'health.finished' && !e.attemptId)));
  return { attempts, failedAttempts, complete: closed && !splitAttempt && end <= Date.now() };
}

export function loadScorecard(path: string, stateDir: string, history: LandingHistory, events: readonly EventRecord[]): Scorecard {
  const raw = readTextFile(path);
  requireCard(raw !== undefined, 'file not found');
  const card = parseJson(raw);
  requireCard(isRecord(card) && card.version === 1 && isRecord(card.outcomes), 'expected version 1 and outcomes');
  const { from, until, billing } = card;
  requireCard(utc(from) && utc(until) && Date.parse(from) < Date.parse(until), 'expected an ordered UTC interval');
  const window = collectAttempts(events, Date.parse(from), Date.parse(until));
  const landings = new Map(history.landings.map(landing => [landing.commit, landing]));
  const seenCommits = new Set<string>();
  const seenGoals = new Set<string>();
  let verifiedOutcomes = 0, unverifiedOutcomes = 0;
  for (const [id, commits] of Object.entries(card.outcomes)) {
    requireCard(isGoalId(id) && Array.isArray(commits) && commits.length > 0, 'expected named groups of commit IDs');
    let complete = true;
    for (const commit of commits) {
      requireCard(isCommitId(commit) && !seenCommits.has(commit), 'invalid or duplicate commit');
      const landing = landings.get(commit);
      seenCommits.add(commit);
      if (!landing?.attemptId || !landing.files.length || !verifiedLanding(stateDir, landing, window.attempts.get(landing.attemptId) ?? [])) {
        complete = false;
        continue;
      }
      requireCard(!seenGoals.has(landing.goalId), 'duplicate goal');
      seenGoals.add(landing.goalId);
    }
    if (complete) verifiedOutcomes++;
    else unverifiedOutcomes++;
  }
  let billedUsd: number | null = null;
  if (billing !== undefined) {
    requireCard(isRecord(billing) && typeof billing.complete === 'boolean' && isRecord(billing.usdByAttempt),
      'expected complete flag and billed USD by attempt');
    let total = 0;
    const entries = Object.entries(billing.usdByAttempt);
    for (const [id, amount] of entries) {
      requireCard(window.attempts.has(id) && typeof amount === 'number' && Number.isFinite(amount) && amount >= 0,
        'unexpected attempt or invalid billed USD');
      total += amount;
    }
    requireCard(Number.isFinite(total), 'billed USD overflow');
    if (billing.complete && window.complete && entries.length > 0 && entries.length === window.attempts.size) billedUsd = total;
  }
  const rate = billedUsd !== null && billedUsd > 0 && !unverifiedOutcomes ? verifiedOutcomes / billedUsd : null;
  return { from, until, attempts: window.attempts.size, failedAttempts: window.failedAttempts,
    verifiedOutcomes, unverifiedOutcomes, billedUsd, verifiedPerUsd: rate !== null && Number.isFinite(rate) ? rate : null };
}
