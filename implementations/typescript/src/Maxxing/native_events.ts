import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export type Strategy = 'direct' | 'diagnose' | 'alternative';
export type AttemptPhase = 'preparing' | 'building' | 'checking' | 'reviewing' |
  'health-checking' | 'awaiting-approval' | 'landing' | 'rolling-back' | 'planning';
export type ActiveAttempt = Readonly<{
  version: 1; pid: number; goalId: string; contractHash: string; attemptId: string;
  attemptNumber: number; strategy: Strategy; phase: AttemptPhase; provider: string; model: string;
  startedAt: string; updatedAt: string; baseCommit: string;
}>;
export type EventKind = 'engine.started' | 'engine.paused' | 'engine.resumed' | 'engine.draining' |
  'approval.requested' | 'approval.decided' | 'approval.cancelled' | 'approval.stale' |
  'attempt.started' | 'attempt.phase' | 'attempt.failed' | 'attempt.succeeded' |
  'check.finished' | 'review.finished' | 'health.finished' | 'goal.landed' | 'goal.parked' |
  'goal.escalated' | 'goal.improved' | 'rollback.applied' | 'plan.finished' | 'plan.skipped' | 'plan.failed' |
  'provider.outage' | 'action.applied' |
  'triage.retry' | 'triage.escalate' | 'triage.failed';
export type EngineEvent = Readonly<{
  kind: EventKind; goalId?: string; contractHash?: string; attemptId?: string; strategy?: Strategy;
  outcome?: string; category?: string; firstTry?: boolean; commit?: string; summary: string;
}>;

export function sanitizeSummary(value: string, end: 'head' | 'tail' = 'head'): string {
  const sanitized = value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/(?:https?|ssh):\/\/\S+/gi, '[redacted URL]')
    .replace(/\b(?:authorization\s*[:=]\s*)?bearer\s+\S+/gi, '[redacted]')
    .replace(/\b(?:[\w-]*token|[\w-]*secret|password|api[_-]?key|authorization)\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi, '[redacted]')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|AKIA)[\w-]+/gi, '[redacted]')
    .replace(/\s+/g, ' ').trim();
  return end === 'tail' ? sanitized.slice(-240) : sanitized.slice(0, 240);
}

const identifier = (value: string) => /^[a-z0-9][a-z0-9_.:/-]{0,127}$/i.test(value) &&
  sanitizeSummary(value) === value ? value : 'redacted';
const digest = (value: string | undefined) => value && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) ? value : undefined;
const timestamp = () => new Date().toISOString();

export function readLocalState(path: string): string | undefined {
  return readLocalBytes(path)?.toString('utf8');
}

export function readLocalBytes(path: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 || stat.size > 4 * 1024 * 1024) throw new Error('Unsafe resilience state file');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export function writeAtomic(path: string, text: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
  try {
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function openEngineEvents(stateDir: string) {
  const heartbeat = join(stateDir, 'active-attempt.json');
  const journal = join(stateDir, 'events.jsonl');

  function emit(event: EngineEvent) {
    const { kind, strategy, firstTry, summary, goalId, contractHash, attemptId, category, outcome, commit } = event;
    const row = { version: 1, ts: timestamp(), kind, strategy, firstTry, summary: sanitizeSummary(summary),
      goalId: goalId && identifier(goalId), contractHash: digest(contractHash), attemptId: attemptId && identifier(attemptId),
      category: category && identifier(category), outcome: outcome && identifier(outcome), commit: digest(commit) };
    const fd = openSync(journal, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY |
      constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
        throw new Error('Unsafe event journal');
      }
      const bytes = Buffer.from(JSON.stringify(row) + '\n');
      if (writeSync(fd, bytes) !== bytes.length) throw new Error('Incomplete engine event write');
    } finally { closeSync(fd); }
  }

  function begin(input: Omit<ActiveAttempt, 'version' | 'pid' | 'startedAt' | 'updatedAt'>) {
    const startedAt = timestamp();
    const context = { goalId: input.goalId, contractHash: input.contractHash, attemptId: input.attemptId,
      strategy: input.strategy, firstTry: input.attemptNumber === 1 };
    let current: ActiveAttempt = {
      ...input, version: 1, pid: process.pid, startedAt, updatedAt: startedAt,
      goalId: identifier(input.goalId), attemptId: identifier(input.attemptId), provider: identifier(input.provider),
      model: identifier(input.model), contractHash: digest(input.contractHash) ?? '', baseCommit: digest(input.baseCommit) ?? '',
    };
    const write = () => writeAtomic(heartbeat, JSON.stringify(current) + '\n');
    const clear = () => {
      const raw = readLocalState(heartbeat);
      if (raw !== undefined) {
        const owner = JSON.parse(raw);
        if (owner.pid === current.pid && owner.startedAt === current.startedAt && owner.attemptId === current.attemptId) {
          rmSync(heartbeat, { force: true });
        }
      }
    };
    write();
    try {
      emit({ ...context, kind: 'attempt.started', summary: 'Attempt started' });
    } catch (error) {
      clear();
      throw error;
    }
    // There is no exit hook on SIGKILL; the next admitted lease removes stale state.
    const pulse = setInterval(() => {
      current = { ...current, updatedAt: timestamp() };
      write();
    }, 5000);
    pulse.unref();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(pulse);
      process.off('exit', close);
      clear();
    };
    process.once('exit', close);
    return {
      phase(phase: AttemptPhase, route?: { provider: string; model: string }) {
        current = { ...current, phase, updatedAt: timestamp(), ...(route && {
          provider: identifier(route.provider), model: identifier(route.model),
        }) };
        write();
        emit({ ...context, kind: 'attempt.phase', summary: `Attempt phase: ${phase}` });
      },
      emit(event: Omit<EngineEvent, keyof typeof context>) { emit({ ...context, ...event }); },
      close,
    };
  }

  return { emit, begin, clearStale: () => rmSync(heartbeat, { force: true }) };
}

export type EngineEvents = ReturnType<typeof openEngineEvents>;
export type AttemptEvents = ReturnType<EngineEvents['begin']>;
