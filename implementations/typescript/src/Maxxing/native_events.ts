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
  'check.finished' | 'review.finished' | 'health.finished' | 'goal.queued' | 'goal.deferred' | 'goal.landed' | 'goal.parked' |
  'goal.escalated' | 'goal.improved' | 'rollback.applied' | 'plan.finished' | 'plan.skipped' | 'plan.failed' |
  'provider.outage' | 'action.applied' | 'proposal.held' | 'proposal.admitted' |
  'triage.retry' | 'triage.escalate' | 'triage.failed' | 'inference.usage' | 'workspace.evidence';
export type InferenceUsageEvent = Readonly<{
  provider: string; model: string; latencyMs: number;
  usage: Readonly<{ inputTokens: number | null; cachedInputTokens: number | null; outputTokens: number | null; reasoningTokens?: number | null }>;
  reason?: string;
  fallback?: Readonly<{ fromProvider: string; fromModel: string; toProvider: string; toModel: string; reason: string }>;
}>;
export type ProposalProvenance = Readonly<{
  proposalId: string; identity: string; disposition: 'held' | 'admitted'; decidedAt: string;
  plannerPass?: string; hill?: string; whyNow?: string;
}>;
export type EngineEvent = Readonly<{
  kind: EventKind; goalId?: string; contractHash?: string; attemptId?: string; strategy?: Strategy;
  outcome?: string; category?: string; retryAt?: number; firstTry?: boolean; commit?: string; summary: string;
  provenance?: ProposalProvenance; inference?: InferenceUsageEvent;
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

// Only these bounded fields are copied; unknown fields and unsafe text are dropped.
function boundProvenance(value: ProposalProvenance | undefined) {
  if (!value) return undefined;
  const text = (item: string | undefined, limit: number) => {
    const clean = item === undefined ? '' : sanitizeSummary(item).slice(0, limit);
    return clean === '' ? undefined : clean;
  };
  const decidedAt = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value.decidedAt) ? value.decidedAt : undefined;
  return {
    proposalId: identifier(value.proposalId),
    identity: /^[a-f0-9]{64}$/.test(value.identity) ? value.identity : undefined,
    disposition: value.disposition === 'admitted' ? 'admitted' : 'held',
    decidedAt,
    plannerPass: value.plannerPass === undefined ? undefined : identifier(value.plannerPass),
    hill: value.hill === undefined ? undefined : identifier(value.hill),
    whyNow: text(value.whyNow, 160),
  };
}

// A null token count means the provider did not report it; any other malformed value is rejected.
export function boundInferenceUsage(value: unknown): InferenceUsageEvent {
  const object = (item: unknown): Record<string, unknown> => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid inference usage event');
    return item as Record<string, unknown>;
  };
  const text = (item: unknown) => {
    if (typeof item !== 'string' || identifier(item) !== item) throw new Error('Invalid inference usage event');
    return item;
  };
  const count = (item: unknown) => {
    if (item !== null && !(typeof item === 'number' && Number.isSafeInteger(item) && item >= 0)) throw new Error('Invalid inference usage event');
    return item as number | null;
  };
  const input = object(value);
  const usage = object(input.usage);
  if (typeof input.latencyMs !== 'number' || !Number.isFinite(input.latencyMs) || input.latencyMs < 0) throw new Error('Invalid inference usage event');
  const result = {
    provider: text(input.provider), model: text(input.model), latencyMs: Math.round(input.latencyMs),
    ...(input.reason === undefined ? {} : { reason: text(input.reason) }),
    usage: { inputTokens: count(usage.inputTokens), cachedInputTokens: count(usage.cachedInputTokens), outputTokens: count(usage.outputTokens),
      ...(usage.reasoningTokens === undefined ? {} : { reasoningTokens: count(usage.reasoningTokens) }) },
  };
  if (input.fallback === undefined) return result;
  const fallback = object(input.fallback);
  return { ...result, fallback: { fromProvider: text(fallback.fromProvider), fromModel: text(fallback.fromModel),
    toProvider: text(fallback.toProvider), toModel: text(fallback.toModel), reason: text(fallback.reason) } };
}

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
    const { kind, strategy, firstTry, summary, goalId, contractHash, attemptId, category, outcome, commit, provenance, inference } = event;
    const row = { version: 1, ts: timestamp(), kind, strategy, firstTry, summary: sanitizeSummary(summary),
      retryAt: kind === 'goal.deferred' && Number.isSafeInteger(event.retryAt) ? event.retryAt : undefined,
      provenance: boundProvenance(provenance),
      inference: kind === 'inference.usage' || inference !== undefined ? boundInferenceUsage(inference) : undefined,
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
