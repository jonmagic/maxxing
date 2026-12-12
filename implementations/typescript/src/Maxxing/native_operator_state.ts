import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseJson } from './native_contracts.ts';
import { readLocalState, sanitizeSummary, type EventKind } from './native_events.ts';

// Shared state-file names inside an engine state directory. Every track reads and writes these exact paths.
export const stateFiles = Object.freeze({
  activeAttempt: 'active-attempt.json',
  events: 'events.jsonl',
  paused: 'paused.json',
  drain: 'drain.json',
  retryRequests: 'retry-requests',
  dismissed: 'dismissed',
  approvals: 'approvals',
  escalations: 'escalations',
  providerHealth: 'provider-health.json',
  failures: 'failures.json',
  proposals: 'proposals.json',
});

export type EventRecord = Readonly<{
  version: 1;
  ts: string;
  kind: string;
  goalId?: string;
  contractHash?: string;
  attemptId?: string;
  strategy?: string;
  outcome?: string;
  category?: string;
  firstTry?: boolean;
  commit?: string;
  summary: string;
}>;

const goalIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const eventKindPattern = /^[a-z][a-z0-9.-]{0,63}$/;
const tokenPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const contractHashPattern = /^[0-9a-f]{64}$/;
export const maxStateFileBytes = 1024 * 1024;

export function isGoalId(value: unknown): value is string {
  return typeof value === 'string' && goalIdPattern.test(value) && !value.includes('..');
}

export function assertGoalId(value: unknown): string {
  if (!isGoalId(value)) throw new Error(`Invalid goal id ${JSON.stringify(value)}`);
  return value;
}

export function isCommitId(value: unknown): value is string {
  return typeof value === 'string' && commitPattern.test(value);
}

export function isToken(value: unknown): value is string {
  return typeof value === 'string' && tokenPattern.test(value);
}

// Accepts only normalized, repository-relative POSIX paths without globs, parent segments, or control characters.
export function repoPathProblem(path: unknown): string | undefined {
  if (typeof path !== 'string' || path.length === 0) return 'path must be a non-empty string';
  if (Buffer.byteLength(path, 'utf8') > 256) return 'path exceeds 256 bytes';
  if (/[\u0000-\u001f\u007f]/.test(path)) return 'path contains control characters';
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return 'path must be repository-relative';
  if (path.includes('\\')) return 'path must use forward slashes';
  if (/[*?[\]{}]/.test(path)) return 'path must not contain glob characters';
  const segments = path.split('/');
  const trailing = segments.at(-1) === '';
  for (const [index, segment] of segments.entries()) {
    if (segment === '' && !(trailing && index === segments.length - 1)) return 'path contains an empty segment';
    if (segment === '.' || segment === '..') return 'path must not contain . or .. segments';
  }
  if (trailing && segments.length === 1) return 'path must not be empty';
  return undefined;
}

export function assertRepoPath(path: unknown, label = 'path'): string {
  const problem = repoPathProblem(path);
  if (problem) throw new Error(`Invalid ${label} ${JSON.stringify(path)}: ${problem}`);
  return path as string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && (error as { code?: unknown }).code === code;
}

// Removes control characters other than newline and tab, then truncates on a UTF-8 boundary.
export function sanitizeText(value: string, maxBytes: number): string {
  const cleaned = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029\uFEFF]/g, '');
  if (Buffer.byteLength(cleaned, 'utf8') <= maxBytes) return cleaned;
  let result = '';
  let bytes = 0;
  for (const char of cleaned) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) break;
    result += char;
    bytes += size;
  }
  return result;
}

// Requires an existing, real directory so a typo never creates a fresh state directory silently.
export function requireDirectory(path: string, label = 'State directory'): void {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) throw new Error(`${label} does not exist: ${path}`);
  if (!info.isDirectory()) throw new Error(`${label} is not a directory: ${path}`);
}

// Creates a private subdirectory and refuses to follow a symlink planted in its place.
export function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory()) throw new Error(`Expected a directory, found another entry: ${path}`);
}

export function writeJsonAtomic(path: string, value: unknown, exclusive = false): void {
  writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`, exclusive);
}

export function writeTextAtomic(path: string, text: string, exclusive = false): void {
  const directory = dirname(path);
  ensurePrivateDirectory(directory);
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error(`Refusing to replace a non-regular file: ${path}`);
  const temporary = join(directory, `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    if (exclusive) linkSync(temporary, path);
    else renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function readTextFile(path: string, limit = maxStateFileBytes): string | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
  if (info.size > limit) throw new Error(`File exceeds ${limit} bytes: ${path}`);
  return readFileSync(path, 'utf8');
}

export function readJsonFile(path: string, limit = maxStateFileBytes): unknown {
  const text = readTextFile(path, limit);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Malformed JSON in ${basename(path)}`, { cause: error });
  }
}

export function removeFile(path: string): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  if (info.isDirectory()) throw new Error(`Refusing to remove a directory: ${path}`);
  rmSync(path, { force: true });
  return true;
}

export function parseEventRecord(value: unknown): EventRecord | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined;
  if (typeof value.ts !== 'string' || Number.isNaN(Date.parse(value.ts))) return undefined;
  if (typeof value.kind !== 'string' || !eventKindPattern.test(value.kind)) return undefined;
  if (typeof value.summary !== 'string') return undefined;
  if (value.goalId !== undefined && !isGoalId(value.goalId)) return undefined;
  if (value.contractHash !== undefined && !(typeof value.contractHash === 'string' && contractHashPattern.test(value.contractHash))) return undefined;
  if (value.commit !== undefined && !isCommitId(value.commit)) return undefined;
  if (value.firstTry !== undefined && typeof value.firstTry !== 'boolean') return undefined;
  for (const key of ['attemptId', 'strategy', 'outcome', 'category'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'string') return undefined;
  }
  return value as EventRecord;
}

export type EventInput = Omit<EventRecord, 'version' | 'ts' | 'kind'> & { kind: EventKind; ts?: string };

// Appends one bounded NDJSON line with O_APPEND so concurrent writers never interleave partial lines.
export function appendEvent(stateDir: string, input: EventInput, now: () => Date = () => new Date()): EventRecord {
  requireDirectory(stateDir);
  const record = { version: 1, ...input, ts: input.ts ?? now().toISOString(), summary: sanitizeSummary(input.summary) };
  const parsed = parseEventRecord(record);
  if (!parsed) throw new Error(`Invalid event record of kind ${JSON.stringify(input.kind)}`);
  const path = join(stateDir, stateFiles.events);
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error('events.jsonl is not a regular file');
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(parsed)}\n`);
  } finally {
    closeSync(fd);
  }
  return parsed;
}

export type ReadEventsOptions = Readonly<{ kind?: string | readonly string[]; goalId?: string; limit?: number; maxBytes?: number }>;

// A missing intervention or attempt changes replay and billing conclusions.
// Unlike the dashboard, neither may silently skip records or read only a tail.
export function readEvidenceJournal(stateDir: string): EventRecord[] | undefined {
  const journal = readLocalState(join(stateDir, stateFiles.events));
  if (journal === undefined) return;
  if (!journal.endsWith('\n')) throw new Error('Incomplete event journal');
  return journal.slice(0, -1).split('\n').map(line => {
    const event = parseEventRecord(parseJson(line));
    if (!event) throw new Error('Invalid event record');
    return event;
  });
}

export function parseEventLines(text: string): EventRecord[] {
  const events: EventRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = parseEventRecord(JSON.parse(line));
      if (event) events.push(event);
    } catch {
      // A torn or hand-edited line is skipped so one bad record never hides the rest of the history.
    }
  }
  return events;
}

// Reads the newest events, oldest first. Only the last `maxBytes` of the log are scanned so a huge log stays cheap.
export function readEvents(stateDir: string, options: ReadEventsOptions = {}): EventRecord[] {
  const path = join(stateDir, stateFiles.events);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isFile()) throw new Error('events.jsonl is not a regular file');
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let text: string;
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, start + offset);
      if (read === 0) break;
      offset += read;
    }
    text = buffer.subarray(0, offset).toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
  } finally {
    closeSync(fd);
  }
  const kinds = options.kind === undefined ? undefined : new Set(typeof options.kind === 'string' ? [options.kind] : options.kind);
  const events = parseEventLines(text).filter(event => (!kinds || kinds.has(event.kind)) && (!options.goalId || event.goalId === options.goalId));
  return options.limit === undefined ? events : events.slice(-Math.max(0, options.limit));
}

export type TelemetrySignature = Readonly<{ signature: string; kind: string; count: number; goals: number; lastSeen: string }>;
export type PhaseDuration = Readonly<{ phase: string; count: number; totalMs: number; averageMs: number; maxMs: number }>;
export type Telemetry = Readonly<{
  attempts: Readonly<{ total: number; firstTry: number; rework: number; reworkRate: number }>;
  outcomes: Readonly<{ firstTrySucceeded: number; reworkSucceeded: number; firstTryFailed: number; reworkFailed: number; landed: number }>;
  signatures: readonly TelemetrySignature[];
  phases: readonly PhaseDuration[];
}>;

const passingOutcomes = new Set(['pass', 'passed', 'approved', 'accepted', 'success', 'succeeded', 'ok']);

function normalizeSignature(event: EventRecord): string {
  const detail = (event.category ?? event.outcome ?? event.summary)
    .toLowerCase()
    .replace(/\b[0-9a-f]{40,64}\b/g, '<hash>')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${event.kind}: ${detail}`;
}

// Pure aggregation over recorded events; callers never mutate state through it.
export function computeTelemetry(events: readonly EventRecord[]): Telemetry {
  const started = new Map<string, boolean>();
  const outcomes = { firstTrySucceeded: 0, reworkSucceeded: 0, firstTryFailed: 0, reworkFailed: 0, landed: 0 };
  const signatures = new Map<string, { kind: string; count: number; goals: Set<string>; lastSeen: string }>();
  const byAttempt = new Map<string, EventRecord[]>();
  for (const event of events) {
    if (event.kind === 'attempt.started' && event.attemptId) started.set(event.attemptId, event.firstTry === true);
    if (event.kind === 'goal.landed') outcomes.landed++;
    if (event.kind === 'attempt.succeeded') outcomes[event.firstTry ? 'firstTrySucceeded' : 'reworkSucceeded']++;
    if (event.kind === 'attempt.failed') outcomes[event.firstTry ? 'firstTryFailed' : 'reworkFailed']++;
    const failing = event.kind === 'attempt.failed' ||
      ((event.kind === 'review.finished' || event.kind === 'check.finished') && event.outcome !== undefined && !passingOutcomes.has(event.outcome.toLowerCase()));
    if (failing) {
      const key = normalizeSignature(event);
      const entry = signatures.get(key) ?? { kind: event.kind, count: 0, goals: new Set<string>(), lastSeen: event.ts };
      entry.count++;
      if (event.goalId) entry.goals.add(event.goalId);
      if (event.ts > entry.lastSeen) entry.lastSeen = event.ts;
      signatures.set(key, entry);
    }
    if (event.attemptId) {
      const group = byAttempt.get(event.attemptId) ?? [];
      group.push(event);
      byAttempt.set(event.attemptId, group);
    }
  }
  const phaseTotals = new Map<string, { count: number; totalMs: number; maxMs: number }>();
  for (const group of byAttempt.values()) {
    for (let i = 0; i < group.length - 1; i++) {
      const event = group[i];
      if (event.kind !== 'attempt.phase') continue;
      const phase = event.summary.replace(/^Attempt phase:\s*/, '').trim() || 'unknown';
      const ms = Math.max(0, Date.parse(group[i + 1].ts) - Date.parse(event.ts));
      const entry = phaseTotals.get(phase) ?? { count: 0, totalMs: 0, maxMs: 0 };
      entry.count++;
      entry.totalMs += ms;
      entry.maxMs = Math.max(entry.maxMs, ms);
      phaseTotals.set(phase, entry);
    }
  }
  const total = started.size;
  const firstTry = [...started.values()].filter(Boolean).length;
  return {
    attempts: { total, firstTry, rework: total - firstTry, reworkRate: total === 0 ? 0 : Math.round(((total - firstTry) / total) * 1000) / 1000 },
    outcomes,
    signatures: [...signatures.entries()]
      .map(([signature, entry]) => ({ signature, kind: entry.kind, count: entry.count, goals: entry.goals.size, lastSeen: entry.lastSeen }))
      .sort((a, b) => b.count - a.count || (a.signature < b.signature ? -1 : 1)),
    phases: [...phaseTotals.entries()]
      .map(([phase, entry]) => ({ phase, count: entry.count, totalMs: entry.totalMs, averageMs: Math.round(entry.totalMs / entry.count), maxMs: entry.maxMs }))
      .sort((a, b) => b.totalMs - a.totalMs || (a.phase < b.phase ? -1 : 1)),
  };
}

export function buildTelemetry(stateDir: string): Telemetry {
  requireDirectory(stateDir);
  return computeTelemetry(readEvents(stateDir));
}

export type PendingApproval = Readonly<{ goalId: string; attemptId: string; commit: string; requestedAt: string; summary: string }>;

// Replays events to find approval requests that no later decision, landing, or dismissal has settled.
export function pendingApprovals(events: readonly EventRecord[]): Map<string, PendingApproval> {
  const pending = new Map<string, PendingApproval>();
  for (const event of events) {
    if (!event.goalId) continue;
    if (event.kind === 'approval.requested' && event.attemptId && event.commit) {
      pending.set(event.goalId, Object.freeze({ goalId: event.goalId, attemptId: event.attemptId, commit: event.commit, requestedAt: event.ts, summary: event.summary }));
    } else if (event.kind === 'goal.landed' || (event.kind === 'action.applied' && event.category === 'dismiss') ||
      ((event.kind === 'approval.decided' || event.kind === 'approval.cancelled') &&
        pending.get(event.goalId)?.attemptId === event.attemptId && pending.get(event.goalId)?.commit === event.commit)) {
      pending.delete(event.goalId);
    }
  }
  return pending;
}
