import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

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

// Event kinds that operator tooling interprets. Engines may append other kinds; readers keep them as plain history.
export const eventKinds = Object.freeze({
  attemptStarted: 'attempt-started',
  attemptFailed: 'attempt-failed',
  landed: 'landed',
  approvalRequested: 'approval-requested',
  approvalDecided: 'approval-decided',
  escalated: 'escalated',
  operatorPause: 'operator-pause',
  operatorResume: 'operator-resume',
  operatorDrain: 'operator-drain',
  operatorRetry: 'operator-retry',
  operatorDismiss: 'operator-dismiss',
  operatorApprove: 'operator-approve',
  operatorReject: 'operator-reject',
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
const maxSummaryBytes = 2048;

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

export function writeJsonAtomic(path: string, value: unknown): void {
  writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function writeTextAtomic(path: string, text: string): void {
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
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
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

export type EventInput = Omit<EventRecord, 'version' | 'ts'> & { ts?: string };

// Appends one bounded NDJSON line with O_APPEND so concurrent writers never interleave partial lines.
export function appendEvent(stateDir: string, input: EventInput, now: () => Date = () => new Date()): EventRecord {
  requireDirectory(stateDir);
  const record = { version: 1, ...input, ts: input.ts ?? now().toISOString(), summary: sanitizeText(input.summary, maxSummaryBytes).replace(/\n/g, ' ') };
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

export type PendingApproval = Readonly<{ goalId: string; attemptId: string; commit: string; requestedAt: string; summary: string }>;

// Replays events to find approval requests that no later decision, landing, or dismissal has settled.
export function pendingApprovals(events: readonly EventRecord[]): Map<string, PendingApproval> {
  const pending = new Map<string, PendingApproval>();
  for (const event of events) {
    if (!event.goalId) continue;
    if (event.kind === eventKinds.approvalRequested && event.attemptId && event.commit) {
      pending.set(event.goalId, Object.freeze({ goalId: event.goalId, attemptId: event.attemptId, commit: event.commit, requestedAt: event.ts, summary: event.summary }));
    } else if (event.kind === eventKinds.approvalDecided || event.kind === eventKinds.landed || event.kind === eventKinds.operatorDismiss) {
      pending.delete(event.goalId);
    }
  }
  return pending;
}
