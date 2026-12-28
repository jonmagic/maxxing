import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { failureSignature } from './native_failures.ts';
import { readEvents, stateFiles } from './native_operator_state.ts';
import type { EventRecord } from './native_operator_state.ts';

export const telemetryPhases = ['building', 'checking', 'reviewing', 'health'] as const;
export type TelemetryPhase = typeof telemetryPhases[number];

export type PhaseStats = Readonly<{ count: number; totalMs: number; maxMs: number; avgMs: number | null }>;
export type FrictionPattern = Readonly<{ signature: string; category: string; count: number; goals: readonly string[]; latestAttempt: string | null }>;
export type TelemetryReport = Readonly<{
  totals: Readonly<{ attempts: number; landed: number; failed: number; firstTryLanded: number; reworkLanded: number; firstTryRate: number | null; firstTryKnown?: number; parkedGoals: number }>;
  frictionPatterns: readonly FrictionPattern[];
  phases: Readonly<Record<TelemetryPhase, PhaseStats>>;
}>;

const maxEventLines = 5000;
const maxFileBytes = 4 * 1024 * 1024;
const maxPatterns = 10;
const parkedThreshold = 2;

type Row = { attempt?: unknown; outcome?: unknown; category?: unknown; timestamp?: unknown; signature?: unknown };
type Ledger = Record<string, { goalId?: unknown; history?: { attempts?: unknown; total?: unknown } }>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function readJson(path: string): unknown {
  try {
    if (statSync(path).size > maxFileBytes) return undefined;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function loadEvents(stateDir: string): EventRecord[] {
  try {
    return readEvents(stateDir, { limit: maxEventLines });
  } catch {
    return [];
  }
}

const phaseOfEvent = (event: EventRecord): TelemetryPhase | undefined => {
  const name = event.summary.replace(/^Attempt phase:\s*/, '').trim();
  return name === 'health-checking' ? 'health' : (telemetryPhases as readonly string[]).includes(name) ? name as TelemetryPhase : undefined;
};

const explicitPhases: Readonly<Record<string, TelemetryPhase>> = { check: 'checking', review: 'reviewing', health: 'health' };

function phaseDurations(events: readonly EventRecord[]): Record<TelemetryPhase, number[]> {
  const durations: Record<TelemetryPhase, number[]> = { building: [], checking: [], reviewing: [], health: [] };
  type Open = { phase: TelemetryPhase; at: number; dropped: boolean };
  const transitions = new Map<string, Open>();
  const explicit = new Map<string, Open>();
  const close = (open: Open | undefined, at: number) => {
    const duration = at - (open?.at ?? NaN);
    if (open && !open.dropped && Number.isFinite(duration) && duration >= 0) durations[open.phase].push(duration);
  };
  for (const event of events) {
    const at = Date.parse(event.ts);
    const key = event.attemptId ?? event.goalId ?? '';
    const [family, action] = event.kind.split('.');
    const explicitPhase = explicitPhases[family];
    if (event.kind === 'attempt.phase') {
      close(transitions.get(key), at);
      transitions.delete(key);
      const phase = phaseOfEvent(event);
      if (phase && Number.isFinite(at)) transitions.set(key, { phase, at, dropped: false });
    } else if (explicitPhase && action === 'started') {
      const open = transitions.get(key);
      if (open?.phase === explicitPhase) open.dropped = true;
      if (Number.isFinite(at)) explicit.set(`${key}\0${explicitPhase}`, { phase: explicitPhase, at, dropped: false });
    } else if (explicitPhase && action === 'finished') {
      const id = `${key}\0${explicitPhase}`;
      if (explicit.has(id)) {
        close(explicit.get(id), at);
        explicit.delete(id);
      } else if (transitions.get(key)?.phase === explicitPhase) {
        close(transitions.get(key), at);
        transitions.delete(key);
      }
    } else if (event.kind === 'attempt.failed' || event.kind === 'attempt.succeeded') {
      close(transitions.get(key), at);
      transitions.delete(key);
      for (const phase of telemetryPhases) explicit.delete(`${key}\0${phase}`);
    }
  }
  return durations;
}

function summarize(values: readonly number[]): PhaseStats {
  const totalMs = values.reduce((sum, value) => sum + value, 0);
  return { count: values.length, totalMs, maxMs: values.reduce((max, value) => Math.max(max, value), 0), avgMs: values.length ? Math.round(totalMs / values.length) : null };
}

export function buildTelemetry(stateDir: string): TelemetryReport {
  const events = loadEvents(stateDir);
  const raw = readJson(join(stateDir, 'attempt-history.json'));
  const ledger: Ledger = isRecord(raw) ? raw as Ledger : {};
  let attempts = 0, landed = 0, failed = 0, firstTryLanded = 0, firstTryKnown = 0;
  const patterns = new Map<string, { category: string; goals: Set<string>; count: number; latest: { at: string; attempt: string } | null }>();
  const patternGoals = new Set<string>();
  const note = (signature: string, category: string, goal: string, attempt: string | null, at: string | null) => {
    const entry = patterns.get(signature) ?? { category, goals: new Set<string>(), count: 0, latest: null };
    entry.count++;
    entry.goals.add(goal);
    if (attempt && (!entry.latest || (at ?? '') >= entry.latest.at)) entry.latest = { at: at ?? '', attempt };
    patterns.set(signature, entry);
    patternGoals.add(goal);
  };
  let hasHistory = false;
  const coveredAttempts = new Set<string>();
  // Attempts already counted in a goal's ledger total but evicted from its retained rows.
  const evictedSlack = new Map<string, number>();
  for (const [hash, entry] of Object.entries(ledger)) {
    if (!isRecord(entry) || !isRecord(entry.history) || !Array.isArray(entry.history.attempts)) continue;
    const goal = typeof entry.goalId === 'string' ? entry.goalId : hash.slice(0, 12);
    const rows = (entry.history.attempts as unknown[]).filter(isRecord) as Row[];
    const total = typeof entry.history.total === 'number' && entry.history.total >= rows.length ? entry.history.total : rows.length;
    hasHistory = hasHistory || rows.length > 0;
    attempts += total;
    for (const row of rows) if (typeof row.attempt === 'string') coveredAttempts.add(row.attempt);
    if (total > rows.length) evictedSlack.set(goal, (evictedSlack.get(goal) ?? 0) + total - rows.length);
    rows.forEach((row, index) => {
      if (row.outcome === 'succeeded') {
        landed++;
        if (total === rows.length) {
          firstTryKnown++;
          if (index === 0) firstTryLanded++;
        }
      } else if (row.outcome === 'failed') {
        failed++;
        const category = typeof row.category === 'string' ? row.category : 'unknown';
        const signature = typeof row.signature === 'string' ? row.signature : failureSignature(category, '');
        note(signature, category, goal, typeof row.attempt === 'string' ? row.attempt : null, typeof row.timestamp === 'string' ? row.timestamp : null);
      }
    });
  }
  const partialLedger = [...evictedSlack.values()].some((slack) => slack > 0);
  if (hasHistory && !partialLedger) {
    // Complete ledger: it alone drives totals.
  } else if (hasHistory) {
    // Partial ledger: add only attempts the ledger does not cover, once each.
    const seen = new Set<string>();
    const outcomes = new Set<string>();
    for (const event of events) {
      const id = event.attemptId;
      if (!id || coveredAttempts.has(id)) continue;
      if (event.kind === 'attempt.started' || event.kind === 'attempt.succeeded' || event.kind === 'attempt.failed') {
        if (!seen.has(id)) {
          seen.add(id);
          const slack = evictedSlack.get(event.goalId ?? '') ?? 0;
          if (slack > 0) evictedSlack.set(event.goalId ?? '', slack - 1);
          else attempts++;
        }
      }
      if (event.kind !== 'attempt.succeeded' && event.kind !== 'attempt.failed') continue;
      if (outcomes.has(id)) continue;
      outcomes.add(id);
      if (event.kind === 'attempt.succeeded') {
        landed++;
        firstTryKnown++;
        if (event.firstTry === true) firstTryLanded++;
      } else {
        failed++;
        const category = event.category ?? 'unknown';
        note(failureSignature(category, ''), category, event.goalId ?? 'unknown', id, event.ts);
      }
    }
  } else {
    for (const event of events) {
      if (event.kind === 'attempt.started') attempts++;
      if (event.kind === 'attempt.succeeded') {
        landed++;
        firstTryKnown++;
        if (event.firstTry === true) firstTryLanded++;
      }
      if (event.kind === 'attempt.failed') {
        failed++;
        const category = event.category ?? 'unknown';
        note(failureSignature(category, ''), category, event.goalId ?? 'unknown', event.attemptId ?? null, event.ts);
      }
    }
  }
  const failures = readJson(join(stateDir, stateFiles.failures));
  let parkedGoals = 0;
  if (isRecord(failures)) {
    for (const [goal, value] of Object.entries(failures)) {
      if (!isRecord(value) || typeof value.count !== 'number') continue;
      if (value.count >= parkedThreshold) parkedGoals++;
      if (!patternGoals.has(goal) && value.count > 0 && typeof value.reason === 'string') {
        note(failureSignature('failure', value.reason), 'failure', goal, null, null);
      }
    }
  }
  const durations = phaseDurations(events);
  return {
    totals: { attempts, landed, failed, firstTryLanded, reworkLanded: firstTryKnown - firstTryLanded, firstTryRate: firstTryKnown > 0 ? firstTryLanded / firstTryKnown : null, ...(firstTryKnown < landed ? { firstTryKnown } : {}), parkedGoals },
    frictionPatterns: [...patterns.entries()]
      .map(([signature, entry]) => ({ signature, category: entry.category, count: entry.count, goals: [...entry.goals].sort(), latestAttempt: entry.latest?.attempt ?? null }))
      .sort((a, b) => b.count - a.count || (a.signature < b.signature ? -1 : 1)).slice(0, maxPatterns),
    phases: { building: summarize(durations.building), checking: summarize(durations.checking), reviewing: summarize(durations.reviewing), health: summarize(durations.health) },
  };
}

export function formatTelemetry(report: TelemetryReport): string {
  const { totals } = report;
  const rate = totals.firstTryRate === null ? 'n/a' : `${(totals.firstTryRate * 100).toFixed(1)}%`;
  const lines = [
    'Telemetry',
    `Attempts: ${totals.attempts}  landed: ${totals.landed}  failed: ${totals.failed}  parked goals: ${totals.parkedGoals}`,
    `First-try landed: ${totals.firstTryLanded}  rework landed: ${totals.reworkLanded}  first-try rate: ${rate}${totals.firstTryKnown === undefined ? '' : ` (${totals.firstTryLanded} of ${totals.firstTryKnown} known; ${totals.landed - totals.firstTryKnown} landed unknown)`}`,
    '', 'Friction patterns:',
  ];
  if (report.frictionPatterns.length === 0) lines.push('  none');
  for (const pattern of report.frictionPatterns) {
    lines.push(`  ${pattern.count}x ${pattern.category} ${pattern.signature.slice(0, 12)} goals=${pattern.goals.join(',')} latest=${pattern.latestAttempt ?? '-'}`);
  }
  lines.push('', 'Phases:');
  for (const phase of telemetryPhases) {
    const stats = report.phases[phase];
    lines.push(`  ${phase}: count=${stats.count} total=${stats.totalMs}ms max=${stats.maxMs}ms avg=${stats.avgMs === null ? 'n/a' : `${stats.avgMs}ms`}`);
  }
  return lines.join('\n');
}

export function formatTelemetryJson(report: TelemetryReport): string {
  return JSON.stringify(report, null, 2);
}
