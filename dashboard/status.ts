import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import { homedir, hostname, loadavg } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { kebabCase, parseMarkdownGoal } from '../implementations/typescript/src/Maxxing/native_markdown_goals.ts';
import { parseApprovalRecord, parseRetryRequest, parseDismissRecord } from '../implementations/typescript/src/Maxxing/native_actions.ts';
import { jsonContractHashes } from '../implementations/typescript/src/Maxxing/native_status.ts';

export type GoalState = 'landed' | 'ready' | 'waiting' | 'failed' | 'parked' | 'dismissed' | 'awaiting-approval' | 'running' | 'escalated';

export type GoalStatus = {
  id: string; title: string; state: GoalState; failures: number; commit: string | null; reason: string | null;
  // The goal id landed before, but under a different contract, so it is not counted as landed.
  revised: boolean; dismissed: boolean; retryRequested: boolean;
};

export type TargetRun = { store: string; state: string; manifest: string };

export type EngineState = 'active' | 'draining' | 'paused' | 'backoff' | 'stale' | 'blocked' | 'idle' | 'error';
export type ActiveAttempt = {
  goalId: string; attemptId: string; attemptNumber: number; strategy: string; phase: string; provider: string;
  model: string; startedAt: number | null; updatedAt: number | null; baseCommit: string | null; pid: number; live: boolean;
};
export type EngineEvent = {
  ts: number; kind: string; goalId: string | null; attemptId: string | null; strategy: string | null;
  outcome: string | null; category: string | null; firstTry: boolean | null; commit: string | null; summary: string;
  contractHash?: string | null; retryAt?: number;
  inference?: InferenceCall | null;
};
// A null count means the provider did not report it.
export type InferenceCall = {
  provider: string; model: string; latencyMs: number; inputTokens: number | null; cachedInputTokens: number | null;
  outputTokens: number | null; reasoningTokens: number | null; fallback: { fromProvider: string; fromModel: string; toProvider: string; toModel: string; reason: string } | null;
};
export type InferenceUsageSummary = {
  calls: number; tokensKnown: number; tokensUnknown: number; fallbacks: number; inputTokens: number; cachedInputTokens: number;
  outputTokens: number; reasoningTokens: number;
  recent: InferenceCall[];
};
export type ProviderHealth = {
  name: string; status: 'ok' | 'degraded' | 'down'; consecutiveFailures: number; backoffUntil: number | null;
  lastCategory: string | null; updatedAt: number | null;
};
export type AttemptSummary = { attemptNumber: number; strategy: string; outcome: string; category: string; ts: number | null };
export type Escalation = {
  goalId: string; category: string; reason: string; updatedAt: number | null; attempts: AttemptSummary[]; suggestedActions: string[];
};
export type PendingApproval = { goalId: string; attemptId: string; commit: string; requestedAt: number };
export type NeedsYou = {
  target: string; goalId: string; title: string; kind: 'escalation' | 'parked' | 'approval'; category: string;
  reason: string; updatedAt: number | null; attempts: number; blocksWork?: boolean; approval: { attemptId: string; commit: string } | null;
};
export type Engine = {
  state: EngineState;
  paused: { at: number | null; reason: string | null } | null;
  draining: { at: number | null } | null;
  active: ActiveAttempt | null;
  providers: ProviderHealth[];
  events: EngineEvent[];
};
export const phaseNames = ['building', 'checking', 'reviewing', 'health'] as const;
export type PhaseName = typeof phaseNames[number];
export type PhaseDuration = { phase: PhaseName; count: number; avgMs: number | null; maxMs: number; totalMs: number };
export type RunStats = {
  landed: number; firstTry: number; firstTryKnown: number; firstTryRate: number | null; failures: { category: string; count: number }[];
  phaseDurations: PhaseDuration[];
  inferenceUsage?: InferenceUsageSummary;
};

export type Friction = {
  firstTry: number; rework: number; reworkRate: number | null;
  topSignature: { category: string; count: number } | null;
  phase: { name: string; elapsedMs: number | null } | null;
};

export type RunStatus = {
  id: string;
  name: string;
  error: string | null;
  notices: string[];
  goals: GoalStatus[];
  landings: Landing[];
  engine: Engine;
  stats: RunStats;
  friction: Friction;
  needsYou: NeedsYou[];
  decisionHistoryLimited?: boolean;
  escalations: Escalation[];
  approvals: PendingApproval[];
  mission: Mission;
  evidence: Evidence;
  capabilities: Capability[];
  planning: Planning;
  learning: Learning;
  // Only an explicit queue manifest "identity" counts; names, paths and Git remotes never do.
  identity?: 'maxxing' | 'other' | 'unknown';
};

export type LearningStage = 'proposed' | 'unfinished' | 'unconfirmed' | 'tested';
export type LearningResult = 'supported' | 'refuted' | 'inconclusive';
// A run counts only when it is completed, has a valid result and completion time, and names supporting records.
export type LearningRun = { id: string; completedAt: number | null; result: LearningResult | null; counted: boolean };
export type LearningItem = {
  key: string; targetId: string; hypothesisId: string; goalId: string | null; hypothesis: string; baseline: string | null;
  experiment: string | null; observations: string[]; stage: LearningStage; result: LearningResult | null; conflict: string | null;
  supporting: string[]; decision: string | null; completedAt: number | null; runs: LearningRun[]; gaps: string[];
};
// Absent means the instrument never wrote the file, so the count is unknown, not zero.
export type Learning = { state: SourceState; items: LearningItem[]; skipped: number; truncated: boolean };

// Attempted, verified and landed are separate claims. Each row joins one attempt only; evidence is never combined across attempts.
export type EvidenceKind = 'attempt' | 'failure' | 'check' | 'review' | 'health' | 'landing' | 'reversal';
export type EvidenceRecord = {
  id: string; kind: EvidenceKind; ts: number | null;
  result: 'started' | 'passed' | 'failed' | 'approved' | 'rejected' | 'landed' | 'applied';
  category: string | null; commit: string | null;
};
export type EvidenceRow = {
  id: string; goalId: string; attemptId: string | null; contract: string | null; commit: string | null; ts: number | null;
  attempted: boolean; verification: 'verified' | 'rejected' | 'unknown'; landing: 'landed' | 'rolled-back' | 'none';
  current: boolean; records: EvidenceRecord[]; gaps: string[];
};
export type CapabilityState = 'verified' | 'retained-unproven' | 'rolled-back' | 'unknown';
export type CapabilitySupport = {
  rowId: string; goalId: string; role: 'current-proof' | 'current-landing' | 'stale-proof' | 'rolled-back';
  commit: string | null; ts: number | null; reversal: string | null;
};
// A named capability is declared by a goal's explicit capability field; otherwise the goal title is only a labelled fallback.
export type Capability = {
  key: string; targetId: string; name: string; named: boolean; aliases: string[]; goals: { id: string; title: string }[];
  everDelivered: boolean; state: CapabilityState; reason: string; support: CapabilitySupport[]; gaps: string[];
};
export type Evidence = {
  rows: EvidenceRow[]; counts: { attempted: number; verified: number; landed: number; rolledBack: number };
  truncated: boolean; unknowns: string[];
};

// A source is absent when its instrumentation never wrote it, and empty when it exists with zero records.
export type SourceState = 'present' | 'empty' | 'absent' | 'oversize' | 'symlink' | 'malformed' | 'unreadable' | 'unknown';
export type MissionSource = {
  name: string; state: SourceState; records: number | null; joinKey: string; time: string; bound: string;
  observedAt: number; occurredAt: number | null;
};
export type MissionHill = {
  key: string; id: string; ordinal: number; title: string; section: string;
  purpose: string | null; acceptance: string | null; completed: boolean;
};
export type MissionHillLink = { state: 'linked' | 'unresolved' | 'none'; key: string | null; id: string | null; label: string | null };
export type MissionGoal = {
  key: string; targetId: string; id: string; title: string; expectedOutcome: string | null; hill: MissionHillLink;
  state: GoalState; origin: 'markdown' | 'queue' | 'admitted'; observedAt: number; occurredAt: number | null;
};
export type Mission = {
  targetId: string; observedAt: number;
  ambition: { state: SourceState; text: string | null; truncated: boolean };
  hills: MissionHill[];
  goals: MissionGoal[];
  sources: MissionSource[];
  unknowns: string[];
};

export type Landing = { commit: string; goal: string; time: number; subject: string; firstTry: boolean | null };

export type Triage = { engines: number; activeEngines: number; landed: number; firstTryRate: number | null; needsYou: number; items: NeedsYou[] };

export type Status = {
  host: string;
  time: number;
  generatedAt: string;
  serverId?: string;
  load: number[];
  repo: { branch: string; commit: string; subject: string; time: number; ahead: number | null; changes: number };
  runs: RunStatus[];
  landings: Landing[];
  triage: Triage;
};

export type Detail = {
  target: string; goal: string; title: string; state: GoalState | 'unknown'; reason: string | null;
  escalation: Escalation | null; approval: PendingApproval | null; events: EngineEvent[];
};

type Json = Record<string, unknown>;
type Reversal = { commit: string; time: number };
type RawLanding = Landing & { full: string; contractHash: string | null; reversal?: Reversal | null };

const run = promisify(execFile);
const home = homedir();
const documentCap = 1024 * 1024;
const tailBytes = 64 * 1024;
const tailEvents = 100;
const feedEvents = 20;
const targetTimeoutMs = 10000;
const goalFileCap = 256 * 1024;
const goalFilesCap = 256;
const listCap = 50;
export const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const categoryPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const targetErrors = new Set([
  'Goal manifest is unreadable', 'Goal manifest is invalid', 'Target repository is unreadable', 'Goal state is unreadable',
  'Timed out reading target',
]);

// Status leaves the machine, so shorten the home path and bound every line.
function tidy(text: string): string {
  return text.replaceAll(home, '~').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 320);
}

// Engine-written prose is bounded and stripped of token-shaped strings before it is shown.
function scrub(value: unknown, cap = 200): string {
  return tidy(text(value))
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|xox[a-z]-)[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\b(bearer|token|password|secret|api[_-]?key)\b(\s*[:=]?\s*)\S+/gi, '$1$2[redacted]')
    .replace(/\b(?![a-f0-9]{40,64}\b)[A-Za-z0-9+/_-]{40,}={0,2}/g, '[redacted]')
    .slice(0, cap);
}

function label(value: unknown, cap = 64): string {
  return text(value).replace(/[^A-Za-z0-9._:/+@ -]/g, '').slice(0, cap);
}

function safeCategory(value: unknown): string | null {
  const category = text(value);
  return categoryPattern.test(category) ? category : null;
}

function record(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function when(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function failureCategory(value: unknown): string {
  const reason = text(value);
  // Match engine-owned prefixes only. The remainder can contain private diagnostics.
  if (reason.startsWith('Repair stalled: candidate repeats an earlier rejection')) return 'Repair stalled: candidate repeats an earlier rejection';
  if (reason.startsWith('Repair stalled: a different candidate has the same failure')) return 'Repair stalled: a different candidate has the same failure';
  if (/^Invalid independent (verdict|rejection reason)/.test(reason)) return 'Independent reviewer returned an invalid verdict';
  if (/^(Target checks rejected|Deterministic gate rejected|Candidate rejected: "Deterministic gate rejected)/.test(reason)) return 'Deterministic checks rejected the candidate';
  if (/^(Target health|Fresh health check|Replay gate) rejected/.test(reason)) return 'Health checks rejected the candidate';
  if (reason.startsWith('Review rejected:') || reason.startsWith('Candidate rejected:')) return 'Independent review rejected the candidate';
  if (reason.startsWith('Native inference failed:')) return 'Provider inference failed';
  if (reason.startsWith('Rolled back unhealthy landing')) return 'Unhealthy landing was rolled back';
  return 'Goal failed; inspect private engine state';
}

async function openRegular(path: string, optional: boolean) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (optional && error?.code === 'ENOENT') return undefined;
    throw error;
  });
  return file;
}

export async function readBounded(path: string, cap: number, optional: boolean): Promise<string | undefined> {
  const file = await openRegular(path, optional);
  if (!file) return undefined;
  try {
    const meta = await file.stat();
    if (!meta.isFile() || meta.size > cap) throw new Error('Invalid dashboard input');
    const { bytesRead, buffer } = await file.read(Buffer.alloc(meta.size + 1), 0, meta.size + 1, 0);
    if (bytesRead !== meta.size) throw new Error('Dashboard input changed while reading');
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await file.close();
  }
}

async function readJson(path: string, optional = false): Promise<unknown> {
  const raw = await readBounded(path, documentCap, optional);
  return raw === undefined ? undefined : JSON.parse(raw);
}

// Engine files beyond the goal list are advisory, so a missing or corrupt one is simply absent.
async function soft(path: string): Promise<unknown> {
  return readJson(path, true).catch(() => undefined);
}

async function listJson(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isFile() && entry.name.endsWith('.json') && idPattern.test(entry.name.slice(0, -5)))
    .map(entry => entry.name.slice(0, -5)).sort();
}

export async function readTail(path: string): Promise<{ lines: string[]; truncated: boolean }> {
  const file = await openRegular(path, true).catch(() => undefined);
  if (!file) return { lines: [], truncated: false };
  try {
    const meta = await file.stat();
    if (!meta.isFile()) return { lines: [], truncated: false };
    const start = Math.max(0, meta.size - tailBytes);
    const buffer = Buffer.alloc(meta.size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    // A bounded read can begin mid-line.
    if (start > 0) lines.shift();
    return { lines: lines.filter(line => line.trim() !== ''), truncated: start > 0 };
  } finally {
    await file.close();
  }
}

const inferenceName = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;

// Returns undefined for any malformed payload so one bad event cannot distort the summary.
function parseInference(value: unknown): InferenceCall | undefined {
  const object = (item: unknown): Json | undefined =>
    item !== null && typeof item === 'object' && !Array.isArray(item) ? item as Json : undefined;
  const name = (item: unknown) => typeof item === 'string' && inferenceName.test(item) ? item : undefined;
  const tokens = (item: unknown) => item === null ? null : typeof item === 'number' && Number.isSafeInteger(item) && item >= 0 ? item : undefined;
  const input = object(value);
  const usage = object(input?.usage);
  if (!input || !usage) return undefined;
  const provider = name(input.provider);
  const model = name(input.model);
  const inputTokens = tokens(usage.inputTokens);
  const cachedInputTokens = tokens(usage.cachedInputTokens);
  const outputTokens = tokens(usage.outputTokens);
  const reasoningTokens = usage.reasoningTokens === undefined ? null : tokens(usage.reasoningTokens);
  const latency = input.latencyMs;
  if (!provider || !model || inputTokens === undefined || cachedInputTokens === undefined || outputTokens === undefined ||
      reasoningTokens === undefined ||
      typeof latency !== 'number' || !Number.isFinite(latency) || latency < 0) return undefined;
  let fallback: InferenceCall['fallback'] = null;
  if (input.fallback !== undefined) {
    const raw = object(input.fallback);
    const parts = raw && [raw.fromProvider, raw.fromModel, raw.toProvider, raw.toModel, raw.reason].map(name);
    if (!raw || !parts || parts.some(part => part === undefined)) return undefined;
    const [fromProvider, fromModel, toProvider, toModel, reason] = parts as string[];
    fallback = { fromProvider, fromModel, toProvider, toModel, reason };
  }
  return { provider, model, latencyMs: Math.round(latency), inputTokens, cachedInputTokens, outputTokens, reasoningTokens, fallback };
}

export function summarizeInference(events: readonly EngineEvent[]): InferenceUsageSummary {
  const calls = events.flatMap(event => event.kind === 'inference.usage' && event.inference ? [event.inference] : []);
  const complete = calls.filter(call => call.inputTokens !== null && call.outputTokens !== null).length;
  return {
    calls: calls.length, tokensKnown: complete, tokensUnknown: calls.length - complete,
    fallbacks: calls.filter(call => call.fallback !== null).length,
    inputTokens: calls.reduce((sum, call) => sum + (call.inputTokens ?? 0), 0),
    cachedInputTokens: calls.reduce((sum, call) => sum + (call.cachedInputTokens ?? 0), 0),
    outputTokens: calls.reduce((sum, call) => sum + (call.outputTokens ?? 0), 0),
    reasoningTokens: calls.reduce((sum, call) => sum + (call.reasoningTokens ?? 0), 0),
    recent: calls.slice(-5),
  };
}

function parseEvent(line: string): EngineEvent | undefined {
  let value: Json;
  try { value = record(JSON.parse(line)); } catch { return undefined; }
  const ts = when(value.ts);
  const kind = text(value.kind);
  if (ts === null || !/^[A-Za-z0-9._:-]{1,64}$/.test(kind)) return undefined;
  const goal = text(value.goalId);
  const commit = text(value.commit);
  return {
    ts, kind, goalId: idPattern.test(goal) ? goal : null, attemptId: label(value.attemptId) || null,
    strategy: label(value.strategy) || null, outcome: safeCategory(value.outcome), category: safeCategory(value.category),
    ...(kind === 'goal.deferred' && typeof value.retryAt === 'number' && Number.isSafeInteger(value.retryAt) &&
      value.retryAt > ts && value.retryAt <= ts + 86400000 && { retryAt: value.retryAt }),
    firstTry: typeof value.firstTry === 'boolean' ? value.firstTry : null,
    commit: /^[a-f0-9]{7,64}$/.test(commit) ? commit : null, summary: scrub(value.summary),
    contractHash: /^[a-f0-9]{64}$/.test(text(value.contractHash)) ? text(value.contractHash) : null,
    inference: kind === 'inference.usage' ? parseInference(value.inference) ?? null : null,
  };
}

export async function readEvents(state: string): Promise<EngineEvent[]> {
  return (await readEventWindow(state)).events;
}

async function readEventWindow(state: string): Promise<{ events: EngineEvent[]; truncated: boolean }> {
  const { lines, truncated } = await readTail(join(state, 'events.jsonl'));
  return {
    events: lines.slice(-tailEvents).map(parseEvent).filter((event): event is EngineEvent => event !== undefined),
    truncated: truncated || lines.length > tailEvents,
  };
}

const isLanded = (event: EngineEvent) => event.commit !== null && event.kind === 'goal.landed' && event.outcome !== 'failed';
const isFailure = (event: EngineEvent) => event.kind === 'attempt.failed';

export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Another user's process still exists even though this one may not signal it.
    return (error as { code?: string })?.code === 'EPERM';
  }
}

function readActive(value: unknown): ActiveAttempt | null {
  const file = record(value);
  if (!idPattern.test(text(file.goalId))) return null;
  const pid = count(file.pid);
  const base = text(file.baseCommit);
  return {
    goalId: text(file.goalId), attemptId: label(file.attemptId), attemptNumber: count(file.attemptNumber),
    strategy: label(file.strategy), phase: label(file.phase), provider: label(file.provider), model: label(file.model),
    startedAt: when(file.startedAt), updatedAt: when(file.updatedAt),
    baseCommit: /^[a-f0-9]{7,64}$/.test(base) ? base.slice(0, 12) : null, pid, live: alive(pid),
  };
}

function readProviders(value: unknown): ProviderHealth[] {
  return Object.entries(record(record(value).providers)).slice(0, 12).map(([name, raw]): ProviderHealth => {
    const entry = record(raw);
    const status = text(entry.status);
    return {
      name: label(name, 40), status: status === 'ok' || status === 'degraded' || status === 'down' ? status : 'degraded',
      consecutiveFailures: count(entry.consecutiveFailures), backoffUntil: when(entry.backoffUntil),
      lastCategory: safeCategory(entry.lastCategory), updatedAt: when(entry.updatedAt),
    };
  });
}

function readEscalation(id: string, value: unknown): Escalation {
  const file = record(value);
  const attempts = Array.isArray(file.attempts) ? file.attempts.slice(-10).map(record) : [];
  const actions = Array.isArray(file.suggestedActions) ? file.suggestedActions.slice(0, 5) : [];
  return {
    goalId: id, category: safeCategory(file.category) ?? 'unknown', reason: scrub(file.reason), updatedAt: when(file.updatedAt),
    attempts: attempts.map(attempt => ({
      attemptNumber: count(attempt.attemptNumber), strategy: label(attempt.strategy, 40),
      outcome: safeCategory(attempt.outcome) ?? 'unknown', category: safeCategory(attempt.category) ?? 'unknown', ts: when(attempt.ts),
    })),
    suggestedActions: actions.map(action => scrub(action, 120)).filter(action => action !== ''),
  };
}

function pendingApprovals(events: EngineEvent[]): PendingApproval[] {
  const pending = new Map<string, PendingApproval>();
  for (const event of events) {
    if (event.goalId === null) continue;
    if (event.kind === 'approval.requested' && event.attemptId !== null && event.commit !== null && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(event.commit)) {
      pending.set(event.goalId, { goalId: event.goalId, attemptId: event.attemptId, commit: event.commit, requestedAt: event.ts });
    } else if (isLanded(event) || (event.kind === 'action.applied' && event.category === 'dismiss') ||
      ((event.kind === 'approval.decided' || event.kind === 'approval.cancelled') &&
        pending.get(event.goalId)?.attemptId === event.attemptId && pending.get(event.goalId)?.commit === event.commit)) {
      pending.delete(event.goalId);
    }
  }
  return [...pending.values()];
}

const landingFormat = '%h%x1f%H%x1f%P%x1f%ct%x1f%(trailers:key=Goal-Id,valueonly,separator=%x2c)%x1f%(trailers:key=Rollback-Of,valueonly,separator=%x2c)%x1f%(trailers:key=Contract-Hash,valueonly,separator=%x2c)%x1f%s%x1e';

// Keeps rolled-back landings, marked by the validated Git rollback commit, so History can still show them.
function parseLandings(log: string): RawLanding[] {
  const rows = log.split('\x1e').map(entry => entry.replace(/^\n/, '').split('\x1f'))
    .filter(fields => fields.length === 8);
  const reversals = new Map(rows.filter(([, , parents, , goal, rollback]) =>
    goal === '' && /^[a-f0-9]{40}$/.test(rollback) && parents === rollback)
    .map(([commit, , , time, , rollback]): [string, Reversal] => [rollback, { commit, time: Number(time) * 1000 }]));
  return rows.filter(([, , , , goal, rollback]) =>
    rollback === '' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(goal))
    .map(([commit, full, , time, goal, , contract, subject]) => ({
      commit, full, goal: tidy(goal), time: Number(time) * 1000, subject: tidy(subject),
      contractHash: /^[a-f0-9]{64}$/.test(contract) ? contract : null, firstTry: null, reversal: reversals.get(full) ?? null,
    }));
}

function readLandings(log: string): RawLanding[] {
  return parseLandings(log).filter(landing => !landing.reversal);
}

function publicLanding({ full: _full, contractHash: _hash, reversal: _reversal, ...landing }: RawLanding): Landing {
  return landing;
}

type LoadedGoal = { goal: Json; markdownHash?: string; origin: MissionGoal['origin'] };

async function isDirectory(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => undefined))?.isDirectory() ?? false;
}

async function markdownGoals(root: string): Promise<{ goals: LoadedGoal[]; skipped: number }> {
  let directory = root;
  for (const folder of ['.maxxing', 'maxxing']) {
    const steering = join(root, folder);
    if (await isDirectory(steering) && await isDirectory(join(steering, 'goals'))) {
      directory = join(steering, 'goals');
      break;
    }
  }
  const entries = await readdir(directory, { withFileTypes: true });
  const names = entries.filter(entry => entry.isFile() && /\.md$/i.test(entry.name) && !/^readme\.md$/i.test(entry.name)).map(entry => entry.name).sort();
  const goals: LoadedGoal[] = [];
  let skipped = Math.max(0, names.length - goalFilesCap);
  for (const name of names.slice(0, goalFilesCap)) {
    try {
      const source = await readBounded(join(directory, name), goalFileCap, false);
      if (source === undefined) { skipped++; continue; }
      const { id, title, dependsOn, contractHash, maxAttempts, hill, metric } = parseMarkdownGoal(source, name);
      goals.push({ goal: { id, title, dependsOn, maxAttempts, hill, metric }, markdownHash: contractHash, origin: 'markdown' });
    } catch { skipped++; }
  }
  return { goals, skipped };
}

async function loadGoals(manifest: string): Promise<{ goals: LoadedGoal[]; skipped: number }> {
  if (await isDirectory(manifest)) return markdownGoals(manifest);
  const queue = await readJson(manifest);
  const configured = record(queue).goals;
  if (!Array.isArray(configured)) throw new Error('Goal manifest is invalid');
  return { goals: configured.map((goal): LoadedGoal => ({ goal: record(goal), origin: 'queue' })), skipped: 0 };
}

export function identityOf(queue: unknown): NonNullable<RunStatus['identity']> {
  const value = record(queue).identity;
  return value === 'maxxing' || value === 'other' ? value : 'unknown';
}

async function readIdentity(manifest: string): Promise<NonNullable<RunStatus['identity']>> {
  if (await isDirectory(manifest)) return 'unknown';
  return identityOf(await soft(manifest));
}

async function stage<T>(message: string, work: Promise<T>): Promise<T> {
  return work.catch(error => {
    throw new Error(targetErrors.has(error?.message) ? error.message : message);
  });
}

// Includes rolled-back landings.
async function readLog(store: string): Promise<RawLanding[]> {
  const { stdout } = await run('/usr/bin/git', [`--git-dir=${store}`, 'log', '--no-notes', '--no-show-signature',
    '--grep=^Goal-Id:', '--grep=^Rollback-Of:', `--format=${landingFormat}`, 'refs/heads/main', '--'], {
    env: { GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
    maxBuffer: documentCap, timeout: 5000,
  });
  return parseLandings(stdout);
}

function emptyEngine(state: EngineState): Engine {
  return { state, paused: null, draining: null, active: null, providers: [], events: [] };
}

const explicitPhases: Readonly<Record<string, PhaseName>> = { check: 'checking', review: 'reviewing', health: 'health' };

function phaseOfEvent(event: EngineEvent): PhaseName | undefined {
  const name = event.summary.replace(/^Attempt phase:\s*/, '').trim();
  return name === 'health-checking' ? 'health' : (phaseNames as readonly string[]).includes(name) ? name as PhaseName : undefined;
}

// Mirrors the CLI telemetry pairing of phase transitions and explicit started/finished events over the bounded event tail.
export function phaseDurations(events: readonly EngineEvent[]): PhaseDuration[] {
  const samples: Record<PhaseName, number[]> = { building: [], checking: [], reviewing: [], health: [] };
  type Open = { phase: PhaseName; at: number; dropped: boolean };
  const transitions = new Map<string, Open>();
  const explicit = new Map<string, Open>();
  const close = (open: Open | undefined, at: number) => {
    const duration = at - (open?.at ?? NaN);
    if (open && !open.dropped && Number.isFinite(duration) && duration >= 0) samples[open.phase].push(duration);
  };
  for (const event of events) {
    const at = event.ts;
    const key = event.attemptId ?? event.goalId ?? '';
    const [family, action] = event.kind.split('.');
    const explicitPhase = Object.hasOwn(explicitPhases, family) ? explicitPhases[family] : undefined;
    if (event.kind === 'attempt.phase') {
      close(transitions.get(key), at);
      transitions.delete(key);
      const phase = phaseOfEvent(event);
      if (phase) transitions.set(key, { phase, at, dropped: false });
    } else if (explicitPhase && action === 'started') {
      const open = transitions.get(key);
      if (open?.phase === explicitPhase) open.dropped = true;
      explicit.set(`${key}\0${explicitPhase}`, { phase: explicitPhase, at, dropped: false });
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
      for (const phase of phaseNames) explicit.delete(`${key}\0${phase}`);
    }
  }
  return phaseNames.flatMap(phase => {
    const values = samples[phase];
    if (values.length === 0) return [];
    const totalMs = values.reduce((sum, value) => sum + value, 0);
    return [{ phase, count: values.length, avgMs: Math.round(totalMs / values.length), maxMs: values.reduce((max, value) => Math.max(max, value), 0), totalMs }];
  });
}

function summarize(events: EngineEvent[], goals: GoalStatus[], landed: number): RunStats {
  const done = events.filter(isLanded);
  const known = done.filter(event => event.firstTry !== null);
  const firstTry = known.filter(event => event.firstTry).length;
  const counts = new Map<string, number>();
  for (const event of events.filter(isFailure)) {
    const category = event.category ?? 'unknown';
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  if (counts.size === 0) {
    for (const goal of goals) if (goal.reason) counts.set(goal.reason, (counts.get(goal.reason) ?? 0) + 1);
  }
  return {
    landed, firstTry, firstTryKnown: known.length, firstTryRate: known.length ? firstTry / known.length : null,
    failures: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([category, total]) => ({ category, count: total })),
    phaseDurations: phaseDurations(events),
    inferenceUsage: summarizeInference(events),
  };
}

export const emptyEvidence = (): Evidence => ({
  rows: [], counts: { attempted: 0, verified: 0, landed: 0, rolledBack: 0 }, truncated: false,
  unknowns: ['Evidence is unavailable for this target'],
});

const recordId = (kind: string, ...parts: (string | number | null)[]) =>
  `${kind}-${createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 12)}`;

const evidenceKinds: Readonly<Record<string, { kind: EvidenceKind; results: readonly EvidenceRecord['result'][] }>> = {
  'attempt.started': { kind: 'attempt', results: ['started'] },
  'attempt.failed': { kind: 'failure', results: ['failed'] },
  'check.finished': { kind: 'check', results: ['passed', 'failed'] },
  'review.finished': { kind: 'review', results: ['approved', 'rejected'] },
  'health.finished': { kind: 'health', results: ['passed', 'failed'] },
};

// Joins bounded events to one goal, contract hash and attempt id, then to Git landings by commit. Nothing is combined across attempts.
export function buildEvidence(events: readonly EngineEvent[], truncated: boolean, history: readonly RawLanding[],
  current: ReadonlyMap<string, RawLanding>): Evidence {
  const attempts = new Map<string, EngineEvent[]>();
  for (const event of events) {
    if (event.goalId === null || event.attemptId === null) continue;
    const key = `${event.goalId}\0${event.attemptId}`;
    attempts.set(key, [...attempts.get(key) ?? [], event]);
  }
  const joined = new Set<string>();
  const rows: EvidenceRow[] = [];
  for (const group of attempts.values()) {
    const { goalId, attemptId } = group[0];
    const started = group.find(event => event.kind === 'attempt.started');
    const contract = started?.contractHash ?? null;
    const valid = group.filter(event => contract !== null && event.contractHash === contract);
    const gaps: string[] = [];
    if (!started) gaps.push(truncated ? 'Attempt start is outside the truncated history' : 'Attempt start is unknown');
    if (contract === null) gaps.push('Contract is unknown');
    if (contract !== null && valid.length < group.length) gaps.push('Evidence for a different or unknown contract was ignored');
    const latest = (kind: string) => valid.filter(event => event.kind === kind).at(-1);
    const check = latest('check.finished');
    const review = latest('review.finished');
    const health = latest('health.finished');
    const failed = latest('attempt.failed');
    if (!check) gaps.push('Matching checks are unknown');
    if (!review) gaps.push('Matching independent review is unknown');
    if (!health) gaps.push('Fresh health is unknown');
    const ordered = check !== undefined && review !== undefined && health !== undefined && check.ts <= review.ts && review.ts <= health.ts;
    if (check && review && health && !ordered) gaps.push('Health is not newer than review and checks');
    const rejected = failed !== undefined || check?.outcome === 'failed' || review?.outcome === 'rejected' || health?.outcome === 'failed';
    const verification: EvidenceRow['verification'] = rejected ? 'rejected'
      : ordered && check.outcome === 'passed' && review.outcome === 'approved' && health.outcome === 'passed' ? 'verified' : 'unknown';
    const done = valid.filter(event => (event.kind === 'attempt.succeeded' || event.kind === 'goal.landed') && event.commit !== null).at(-1);
    const commit = done?.commit ?? null;
    const landing = commit === null ? undefined : history.find(item => item.goal === goalId
      && (item.full.startsWith(commit) || commit.startsWith(item.commit)) && (item.contractHash === null || item.contractHash === contract));
    if (landing) joined.add(landing.full);
    const records: EvidenceRecord[] = valid.flatMap(event => {
      const spec = evidenceKinds[event.kind];
      const result = spec?.results.find(name => name === event.outcome || (event.kind === 'attempt.started' && name === 'started')
        || (event.kind === 'attempt.failed' && name === 'failed'));
      return spec && result ? [{ id: recordId(spec.kind, goalId, attemptId, event.ts, event.kind), kind: spec.kind, ts: event.ts, result,
        category: event.kind === 'attempt.failed' ? event.category : null, commit: null }] : [];
    });
    if (landing) records.push(...landingRecords(landing));
    rows.push({
      id: recordId('evidence', goalId, attemptId, commit), goalId, attemptId, contract, commit: landing?.commit ?? commit?.slice(0, 12) ?? null,
      ts: records.reduce<number | null>((max, record) => record.ts !== null && (max === null || record.ts > max) ? record.ts : max, null),
      attempted: started !== undefined, verification, landing: landing ? landing.reversal ? 'rolled-back' : 'landed' : 'none',
      current: landing !== undefined && !landing.reversal && current.get(goalId)?.full === landing.full,
      records: records.slice(0, 12), gaps: gaps.slice(0, 6),
    });
  }
  for (const landing of history) {
    if (joined.has(landing.full)) continue;
    rows.push({
      id: recordId('evidence', landing.goal, null, landing.full), goalId: landing.goal, attemptId: null, contract: landing.contractHash,
      commit: landing.commit, ts: landing.time, attempted: false, verification: 'unknown', landing: landing.reversal ? 'rolled-back' : 'landed',
      current: !landing.reversal && current.get(landing.goal)?.full === landing.full, records: landingRecords(landing),
      gaps: ['Historical delivery only: no attempt evidence is joined to this landing'],
    });
  }
  rows.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  const unknowns: string[] = [];
  if (truncated) unknowns.push('Event history is truncated; older attempts are unknown');
  if (events.length === 0) unknowns.push('No attempt events are available');
  return {
    rows: rows.slice(0, listCap), truncated, unknowns,
    counts: {
      attempted: rows.filter(row => row.attempted).length,
      verified: rows.filter(row => row.verification === 'verified' && row.landing !== 'rolled-back').length,
      landed: rows.filter(row => row.landing === 'landed' && row.current).length,
      rolledBack: rows.filter(row => row.landing === 'rolled-back').length,
    },
  };
}

function landingRecords(landing: RawLanding): EvidenceRecord[] {
  const records: EvidenceRecord[] = [{ id: recordId('landing', landing.goal, landing.full), kind: 'landing', ts: landing.time,
    result: 'landed', category: null, commit: landing.commit }];
  if (landing.reversal) records.push({ id: recordId('reversal', landing.goal, landing.full, landing.reversal.commit), kind: 'reversal',
    ts: landing.reversal.time, result: 'applied', category: null, commit: landing.reversal.commit.slice(0, 12) });
  return records;
}

export type CapabilityDeclaration = { goalId: string; title: string; name: string | null; aliases: string[] };

// Present behavior needs a verified row whose landing is the current, unreversed one. Delivery, rollback and verification never prove each other.
export function buildCapabilities(targetId: string, declarations: readonly CapabilityDeclaration[], evidence: Evidence): Capability[] {
  const groups = new Map<string, CapabilityDeclaration[]>();
  const seen = new Set(declarations.map(item => item.goalId));
  const all = [...declarations, ...evidence.rows.filter(row => !seen.has(row.goalId) && seen.add(row.goalId))
    .map((row): CapabilityDeclaration => ({ goalId: row.goalId, title: '', name: null, aliases: [] }))];
  for (const item of all) {
    const key = item.name === null ? `goal:${item.goalId}` : `name:${item.name.toLowerCase().replace(/\s+/g, ' ')}`;
    groups.set(key, [...groups.get(key) ?? [], item]);
  }
  return [...groups.entries()].slice(0, listCap).map(([key, items]): Capability => {
    const named = items[0].name !== null;
    const ids = new Set(items.map(item => item.goalId));
    const rows = evidence.rows.filter(row => ids.has(row.goalId));
    const landed = rows.filter(row => row.landing !== 'none');
    const live = rows.filter(row => row.landing === 'landed' && row.current);
    const proof = live.filter(row => row.verification === 'verified');
    const staleProof = rows.filter(row => row.verification === 'verified' && row.landing !== 'rolled-back' && !live.includes(row));
    const gaps: string[] = [];
    let state: CapabilityState;
    let reason: string;
    if (proof.length > 0) {
      state = 'verified'; reason = 'A current landing has matching checks, independent review and fresh health.';
    } else if (live.length > 0) {
      state = 'retained-unproven';
      reason = rows.some(row => row.verification === 'verified' && !live.includes(row)) ? 'Landed and retained, but the only verification belongs to an older or reversed landing.'
        : 'Landed and retained, but no matching verification is recorded for the current landing.';
    } else if (landed.some(row => row.landing === 'rolled-back') && !landed.some(row => row.landing === 'landed')) {
      state = 'rolled-back'; reason = 'Every recorded landing was reversed.';
    } else {
      state = 'unknown';
      reason = landed.length > 0 ? 'A landing exists but it is not confirmed as the current one.' : 'No landing is recorded; that is unknown, not absent.';
    }
    if (evidence.truncated) gaps.push('Event history is truncated; older delivery is unknown');
    if (rows.some(row => row.gaps.length > 0) && state !== 'verified') gaps.push('Some rows have missing evidence');
    const links = (list: EvidenceRow[], role: CapabilitySupport['role']) => list.map((row): CapabilitySupport => ({
      rowId: row.id, goalId: row.goalId, role, commit: row.commit, ts: row.ts,
      reversal: row.records.find(record => record.kind === 'reversal')?.commit ?? null,
    }));
    const support = [...links(proof, 'current-proof'), ...links(live.filter(row => !proof.includes(row)), 'current-landing'),
      ...links(staleProof, 'stale-proof'), ...links(rows.filter(row => row.landing === 'rolled-back'), 'rolled-back')]
      .filter((item, index, list) => list.findIndex(other => other.rowId === item.rowId && other.role === item.role) === index);
    const name = named ? items[0].name! : items[0].title || items[0].goalId;
    const aliases = [...new Set(items.flatMap(item => item.aliases))].slice(0, 8);
    return {
      key: `${targetId}:${key}`, targetId, name, named, aliases, goals: items.slice(0, 10).map(item => ({ id: item.goalId, title: item.title })),
      everDelivered: landed.length > 0, state, reason, support: support.slice(0, 12), gaps,
    };
  });
}

function frictionSummary(stats: RunStats, active: ActiveAttempt | null, now: number): Friction {
  const rework = stats.firstTryKnown - stats.firstTry;
  return {
    firstTry: stats.firstTry, rework,
    reworkRate: stats.firstTryKnown ? rework / stats.firstTryKnown : null,
    topSignature: stats.failures[0] ?? null,
    phase: active ? { name: active.phase, elapsedMs: active.startedAt === null ? null : Math.max(0, (active.live ? now : active.updatedAt ?? now) - active.startedAt) } : null,
  };
}

const emptyFriction: Friction = { firstTry: 0, rework: 0, reworkRate: null, topSignature: null, phase: null };

function engineState(active: ActiveAttempt | null, paused: boolean, draining: boolean, providers: ProviderHealth[],
  needsYou: number, ready: number, now: number): EngineState {
  if (active?.live) return draining ? 'draining' : 'active';
  if (paused) return 'paused';
  if (providers.some(provider => provider.status === 'down' && provider.backoffUntil !== null && provider.backoffUntil > now)) return 'backoff';
  if (active) return 'stale';
  if (draining) return 'draining';
  return needsYou > 0 && ready === 0 ? 'blocked' : 'idle';
}

const steeringCap = 64 * 1024;
const ambitionChars = 4000;
const hillsCap = 32;
const sectionChars = 400;

export function emptyMission(targetId: string, observedAt: number): Mission {
  return {
    targetId, observedAt, ambition: { state: 'unknown', text: null, truncated: false }, hills: [], goals: [], sources: [],
    unknowns: ['Mission evidence is unavailable for this target'],
  };
}

async function steeringDirectory(manifest: string): Promise<string | undefined> {
  if (!await isDirectory(manifest)) return dirname(manifest);
  if (basename(manifest) === 'goals') return dirname(manifest);
  for (const folder of ['.maxxing', 'maxxing']) if (await isDirectory(join(manifest, folder))) return join(manifest, folder);
  return undefined;
}

// Never follows a symlink and never reads past the cap, so a hostile steering file stays a named unknown.
async function steeringFile(directory: string | undefined, name: string): Promise<{ state: SourceState; text: string }> {
  if (directory === undefined) return { state: 'absent', text: '' };
  const path = join(directory, name);
  const meta = await lstat(path).catch(error => (error as { code?: string })?.code === 'ENOENT' ? null : undefined);
  if (meta === null) return { state: 'absent', text: '' };
  if (meta === undefined) return { state: 'unreadable', text: '' };
  if (meta.isSymbolicLink()) return { state: 'symlink', text: '' };
  if (!meta.isFile()) return { state: 'unreadable', text: '' };
  if (meta.size > steeringCap) return { state: 'oversize', text: '' };
  const raw = await readBounded(path, steeringCap, true).catch(() => undefined);
  if (raw === undefined) return { state: 'unreadable', text: '' };
  if (raw.includes('\0')) return { state: 'malformed', text: '' };
  return { state: raw.trim() === '' ? 'empty' : 'present', text: raw };
}

function boundedProse(value: string, cap: number): { text: string; truncated: boolean } {
  let clipped = false;
  const lines = value.replace(/\r\n?/g, '\n').split('\n').map(line => {
    if (line.length > 320) clipped = true;
    return scrub(line, 600);
  });
  const joined = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text: joined.slice(0, cap), truncated: clipped || joined.length > cap };
}

function parseHills(targetId: string, source: string): { hills: MissionHill[]; extra: number } {
  const hills: MissionHill[] = [];
  const seen = new Set<string>();
  let extra = 0;
  let current: { title: string; lines: string[] } | undefined;
  let fenced = false;
  const finish = () => {
    if (!current) return;
    const id = kebabCase(current.title).slice(0, 128);
    if (id === '' || seen.has(id) || hills.length >= hillsCap) { extra++; return; }
    seen.add(id);
    const field = (pattern: RegExp): string | null => {
      for (const line of current!.lines) {
        const value = pattern.exec(line)?.[1];
        if (value !== undefined && value.trim() !== '') return scrub(value.replace(/\*\*/g, ''), 300);
      }
      return null;
    };
    // Completion is only what the document explicitly declares, never inferred from goals.
    const declared = field(/^\s*(?:[-*]\s+)?(?:\*\*)?status(?:\*\*)?\s*:\s*(.*)$/i);
    hills.push({ key: `${targetId}:${id}`, id, ordinal: hills.length + 1, title: scrub(current.title, 120),
      section: boundedProse(current.lines.join('\n'), sectionChars).text,
      purpose: field(/^\s*(?:[-*]\s+)?(?:\*\*)?purpose(?:\*\*)?\s*:\s*(.*)$/i),
      acceptance: field(/^\s*(?:[-*]\s+)?(?:\*\*)?(?:acceptance|done when)(?:\*\*)?\s*:\s*(.*)$/i),
      completed: declared !== null && /^(complete|completed|done)\b/i.test(declared) });
  };
  for (const line of source.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? null : /^##[ \t]+(\S.*?)[ \t#]*$/.exec(line);
    if (heading) { finish(); current = { title: heading[1], lines: [] }; } else current?.lines.push(line);
  }
  finish();
  return { hills, extra };
}

type MissionInput = {
  id: string; manifest: string; state: string; loaded: LoadedGoal[]; goals: GoalStatus[]; landingOf: Map<string, RawLanding>;
  now: number; skipped: number; events: number; admitted: number | undefined; failures: number | undefined; landings: number;
};

async function recordSource(state: string, name: string, now: number, spec: Pick<MissionSource, 'joinKey' | 'time' | 'bound'>,
  records: (value: unknown) => number | null): Promise<MissionSource> {
  const base = { name, ...spec, observedAt: now, occurredAt: null };
  const meta = await lstat(join(state, name)).catch(() => undefined);
  if (!meta) return { ...base, state: 'absent', records: null };
  if (meta.isSymbolicLink()) return { ...base, state: 'symlink', records: null };
  if (!meta.isFile()) return { ...base, state: 'unreadable', records: null };
  if (meta.size > documentCap) return { ...base, state: 'oversize', records: null };
  try {
    const count = records(await readJson(join(state, name), true));
    return { ...base, state: count === 0 ? 'empty' : 'present', records: count, occurredAt: meta.mtimeMs };
  } catch {
    return { ...base, state: 'malformed', records: null };
  }
}

const listLength = (value: unknown): number | null => Array.isArray(value) ? value.length : null;

async function readMission(input: MissionInput): Promise<Mission> {
  const { id, manifest, state, loaded, goals, landingOf, now } = input;
  const directory = await steeringDirectory(manifest);
  const [ambitionFile, hillsFile] = await Promise.all([steeringFile(directory, 'ambition.md'), steeringFile(directory, 'hills.md')]);
  const unknowns: string[] = [];
  const ambitionText = ambitionFile.state === 'present' ? boundedProse(ambitionFile.text, ambitionChars) : undefined;
  const parsed = hillsFile.state === 'present' ? parseHills(id, hillsFile.text) : { hills: [], extra: 0 };
  let hillsState: SourceState = hillsFile.state;
  if (hillsFile.state === 'present' && parsed.hills.length === 0) hillsState = 'malformed';
  if (ambitionFile.state !== 'present') unknowns.push(`Approved ambition is unknown: ambition.md is ${ambitionFile.state}`);
  if (hillsState !== 'present') unknowns.push(`Hill order is unknown: hills.md is ${hillsState}`);
  if (parsed.extra > 0) unknowns.push(`${parsed.extra} hill ${parsed.extra === 1 ? 'section was' : 'sections were'} duplicate, unnamed or beyond the limit`);
  if (input.skipped > 0) unknowns.push(`${input.skipped} goal ${input.skipped === 1 ? 'file was' : 'files were'} skipped`);

  const hillIds = new Set(parsed.hills.map(hill => hill.id));
  const missionGoals = loaded.slice(0, goalFilesCap).map(({ goal, origin }, index): MissionGoal => {
    const goalId = text(goal.id);
    const requested = text(goal.hill).trim();
    const hillId = kebabCase(requested).slice(0, 128);
    const hill: MissionHillLink = requested === '' ? { state: 'none', key: null, id: null, label: null }
      : hillIds.has(hillId) ? { state: 'linked', key: `${id}:${hillId}`, id: hillId, label: scrub(requested, 128) }
      : { state: 'unresolved', key: null, id: null, label: scrub(requested, 128) };
    const outcome = scrub(goal.metric, 300);
    return {
      key: `${id}:${tidy(goalId)}`, targetId: id, id: tidy(goalId), title: goals[index]?.title ?? tidy(text(goal.title)),
      expectedOutcome: outcome === '' ? null : outcome, hill, state: goals[index]?.state ?? 'ready', origin,
      observedAt: now, occurredAt: landingOf.get(goalId)?.time ?? null,
    };
  });
  const unresolved = missionGoals.filter(goal => goal.hill.state === 'unresolved').length;
  if (unresolved > 0) unknowns.push(`${unresolved} goal ${unresolved === 1 ? 'hill label does' : 'hill labels do'} not match a hill`);
  if (missionGoals.some(goal => goal.expectedOutcome === null)) unknowns.push('Some goals do not state an expected outcome');

  const file = (name: string, source: { state: SourceState; text: string }, spec: Pick<MissionSource, 'joinKey' | 'time' | 'bound'>,
    records: number | null): MissionSource => ({
    name, state: source.state, records, ...spec, observedAt: now, occurredAt: null,
  });
  const sources: MissionSource[] = [
    file('ambition.md', ambitionFile, { joinKey: 'target', time: 'observed at read; no occurrence time', bound: '64 KiB read, 4000 characters shown' }, null),
    file('hills.md', { state: hillsState, text: '' }, { joinKey: 'target and kebab-case level-two heading', time: 'observed at read; no occurrence time',
      bound: '64 KiB read, 32 hills, 400 characters per section' }, hillsState === 'present' ? parsed.hills.length : null),
    { name: 'goals', state: loaded.length === 0 ? 'empty' : 'present', records: loaded.length, joinKey: 'target and goal id',
      time: 'observed at read; no occurrence time', bound: '256 files of 256 KiB', observedAt: now, occurredAt: null },
    await recordSource(state, 'admitted.json', now, { joinKey: 'target and goal id', time: 'file modified time', bound: '1 MiB' }, listLength),
    await recordSource(state, 'proposals.json', now, { joinKey: 'target and goal id', time: 'file modified time', bound: '1 MiB' }, listLength),
    await recordSource(state, 'planner.json', now, { joinKey: 'target', time: 'file modified time', bound: '1 MiB' }, () => 1),
    await recordSource(state, 'failures.json', now, { joinKey: 'target and goal id', time: 'file modified time', bound: '1 MiB' },
      value => Object.keys(record(value)).length),
    { name: 'events.jsonl', state: input.events === 0 ? 'empty' : 'present', records: input.events, joinKey: 'target, goal id and attempt id',
      time: 'event time is when it occurred; read time is when it was observed', bound: 'last 64 KiB, 100 events', observedAt: now, occurredAt: null },
    { name: 'git trailers', state: input.landings === 0 ? 'empty' : 'present', records: input.landings, joinKey: 'target, Goal-Id and Contract-Hash',
      time: 'commit time is when it occurred', bound: 'main branch, 1 MiB of log', observedAt: now, occurredAt: null },
    { name: 'verification', state: 'unknown', records: null, joinKey: 'target and goal id', time: 'unknown', bound: 'not read', observedAt: now, occurredAt: null },
    { name: 'experiments', state: 'unknown', records: null, joinKey: 'target and goal id', time: 'unknown', bound: 'not read', observedAt: now, occurredAt: null },
  ];
  for (const source of sources) {
    if (source.state === 'absent' || source.state === 'oversize' || source.state === 'symlink' || source.state === 'malformed' || source.state === 'unreadable') {
      if (source.name !== 'ambition.md' && source.name !== 'hills.md') unknowns.push(`${source.name} is ${source.state}`);
    }
  }
  return {
    targetId: id, observedAt: now,
    ambition: { state: ambitionFile.state, text: ambitionText?.text ?? null, truncated: ambitionText?.truncated ?? false },
    hills: parsed.hills, goals: missionGoals, sources, unknowns: unknowns.slice(0, 20),
  };
}

// Reads only steering, the manifest and state files; landed maps goal ids to commit times so callers need no Git.
export async function collectMission(target: TargetRun, id: string, landed: ReadonlyMap<string, number> = new Map(), now = Date.now()): Promise<Mission> {
  try {
    const { goals: loaded, skipped } = await loadGoals(target.manifest);
    const landingOf = new Map(loaded.flatMap(({ goal }) => {
      const time = landed.get(text(goal.id));
      return time === undefined ? [] : [[text(goal.id), { time } as RawLanding] as const];
    }));
    const goals = loaded.map(({ goal }) => ({ title: tidy(text(goal.title)), state: landingOf.has(text(goal.id)) ? 'landed' : 'ready' }) as GoalStatus);
    return await readMission({ id, manifest: target.manifest, state: target.state, loaded, goals, landingOf, now, skipped, events: 0,
      admitted: undefined, failures: undefined, landings: landingOf.size });
  } catch {
    return emptyMission(id, now);
  }
}

export type Origin = 'human' | 'engine' | 'unknown';
export type PlanningFlag = 'conflict' | 'obsolete' | 'no-rationale' | 'blocked-dependency' | 'missing-steering';
export type PlanningItem = {
  id: string; title: string | null; disposition: 'operator' | 'admitted' | 'held' | 'pending'; origin: Origin;
  hill: string | null; hillState: 'linked' | 'unresolved' | 'none'; rationale: string | null; decidedAt: number | null;
  reason: string | null; direction: { state: 'advances' | 'unknown'; text: string }; flags: PlanningFlag[];
  evidence: { source: string; kind: string; at: number | null; ref: string | null }[];
};
export type ReadinessKind = 'runnable' | 'dependency-blocked' | 'planning-active' | 'cooldown' | 'needs-human' | 'paused' | 'exhausted' | 'unknown';
export type Planning = {
  proposalHolds: { total: number; sourceLimit: number };
  health: 'fresh' | 'stale' | 'outage' | 'unknown';
  readiness: { kind: ReadinessKind; count: number | null; detail: string }[];
  recommendation: { kind: 'none' | 'supply-goals' | 'supply-hills' | 'supply-ambition'; reason: string };
  items: PlanningItem[]; omitted: number;
  lastPlan: { kind: string; category: string | null; at: number | null } | null;
};
export type PlanningEvent = {
  kind: string; ts: number; goalId: string | null; category: string | null;
  provenance: { proposalId: string; plannerPass: string | null; hill: string | null; whyNow: string | null; decidedAt: number | null; identity: string | null } | null;
};
export type PlanningInput = {
  now: number; loaded: readonly LoadedGoal[]; goals: readonly GoalStatus[]; proposals: unknown; events: readonly PlanningEvent[] | undefined;
  planner: { finishedAt: number | null; emptyPasses: number } | null; engine: Pick<Engine, 'state' | 'paused' | 'active'>;
  mission: Pick<Mission, 'ambition' | 'hills' | 'sources'>;
};

const planningKinds = new Set(['proposal.held', 'proposal.admitted', 'plan.finished', 'plan.skipped', 'plan.failed']);
const planningStaleMs = 3 * 24 * 60 * 60 * 1000;
const planningItemCap = 50;

export const emptyPlanning = (): Planning => ({
  proposalHolds: { total: 0, sourceLimit: 0 },
  health: 'unknown', readiness: [{ kind: 'unknown', count: null, detail: 'Planning evidence is unavailable' }],
  recommendation: { kind: 'none', reason: 'Unknown evidence is not a request for work' }, items: [], omitted: 0, lastPlan: null,
});

function parsePlanningEvent(line: string): PlanningEvent | undefined {
  let value: Json;
  try { value = record(JSON.parse(line)); } catch { return undefined; }
  const ts = when(value.ts);
  const kind = text(value.kind);
  if (ts === null || !planningKinds.has(kind)) return undefined;
  const goal = text(value.goalId);
  const raw = record(value.provenance);
  const proposalId = text(raw.proposalId);
  return {
    kind, ts, goalId: idPattern.test(goal) ? goal : null, category: safeCategory(value.category),
    provenance: idPattern.test(proposalId) ? {
      proposalId, plannerPass: label(raw.plannerPass) || null, hill: label(raw.hill, 128) || null,
      whyNow: scrub(raw.whyNow, 160) || null, decidedAt: when(raw.decidedAt),
      identity: /^[a-f0-9]{64}$/.test(text(raw.identity)) ? text(raw.identity) : null,
    } : null,
  };
}

// The journal tail is bounded, so older decisions simply have no lineage and stay unknown.
async function readPlanningEvents(state: string): Promise<PlanningEvent[] | undefined> {
  const meta = await lstat(join(state, 'events.jsonl')).catch(() => undefined);
  if (!meta) return undefined;
  const { lines } = await readTail(join(state, 'events.jsonl'));
  return lines.map(parsePlanningEvent).filter((event): event is PlanningEvent => event !== undefined);
}

async function readPlanner(state: string): Promise<PlanningInput['planner']> {
  const value = record(await soft(join(state, 'planner.json')));
  return Object.keys(value).length === 0 ? null : { finishedAt: when(value.finishedAt), emptyPasses: count(value.emptyPasses) };
}

export function buildPlanning(input: PlanningInput): Planning {
  const { now, loaded, goals, engine, mission } = input;
  const events = input.events ?? [];
  const hills = new Map(mission.hills.map(hill => [hill.id, hill.title]));
  const hillsState = mission.sources.find(source => source.name === 'hills.md')?.state ?? 'unknown';
  const steeringKnown = hillsState === 'present';
  const decisions = new Map<string, PlanningEvent>();
  for (const event of events) {
    if (event.provenance && (event.kind === 'proposal.held' || event.kind === 'proposal.admitted')) decisions.set(`${event.kind}:${event.provenance.proposalId}`, event);
  }
  const stateOf = new Map(goals.map(goal => [goal.id, goal.state]));
  const loadedIds = new Set(loaded.map(({ goal }) => text(goal.id)));
  const seen = new Map<string, number>();
  const items: PlanningItem[] = [];

  const describe = (id: string, title: string | null, disposition: PlanningItem['disposition'], origin: Origin, requested: string,
    event: PlanningEvent | undefined, rationale: string | null, reason: string | null, dependsOn: unknown): PlanningItem => {
    const hillId = kebabCase(requested).slice(0, 128);
    const linked = requested !== '' && steeringKnown && hills.has(hillId);
    const flags: PlanningFlag[] = [];
    if (requested !== '' && !steeringKnown) flags.push('missing-steering');
    if (disposition === 'admitted' && rationale === null) flags.push('no-rationale');
    if (Array.isArray(dependsOn) && dependsOn.some(dep => stateOf.get(String(dep)) !== 'landed')) flags.push('blocked-dependency');
    const provenance = event?.provenance;
    return {
      id: tidy(id), title, disposition, origin, hill: requested === '' ? null : scrub(requested, 128),
      hillState: requested === '' ? 'none' : linked ? 'linked' : 'unresolved', rationale, decidedAt: provenance?.decidedAt ?? event?.ts ?? null,
      reason, flags,
      direction: linked ? { state: 'advances', text: `Declares hill ${hills.get(hillId)}${rationale ? `: ${rationale}` : ''}`.slice(0, 300) }
        : { state: 'unknown', text: 'Unknown: no declared hill matches a known hill' },
      evidence: event ? [{ source: 'events.jsonl', kind: event.kind, at: event.ts, ref: provenance?.plannerPass ?? provenance?.identity?.slice(0, 12) ?? null }] : [],
    };
  };

  loaded.forEach(({ goal, origin }, index) => {
    const id = text(goal.id);
    seen.set(id, (seen.get(id) ?? 0) + 1);
    const event = decisions.get(`proposal.admitted:${id}`);
    const engineMade = origin === 'admitted' && event?.provenance?.plannerPass != null;
    const item = describe(id, goals[index]?.title ?? null, origin === 'admitted' ? 'admitted' : 'operator',
      origin === 'admitted' ? engineMade ? 'engine' : 'unknown' : 'human', text(goal.hill).trim(), event,
      event?.provenance?.whyNow ?? null, null, goal.dependsOn);
    if (origin !== 'admitted') item.flags = item.flags.filter(flag => flag !== 'no-rationale');
    items.push(item);
  });
  // Summarize before the item cap. A long history must not hide a current hold.
  const proposalHolds = { total: 0, sourceLimit: 0 };
  const proposals = Array.isArray(input.proposals) ? input.proposals : [];
  for (const entry of proposals) {
    const value = record(entry);
    const id = text(value.id);
    if (!idPattern.test(id)) continue;
    const event = decisions.get(`proposal.held:${id}`);
    const held = value.reason === 'needs-human';
    const item = describe(id, scrub(value.title, 120) || null, held ? 'held' : 'pending', event?.provenance?.plannerPass ? 'engine' : 'unknown',
      (event?.provenance?.hill ?? text(value.hill)).trim(), event, event?.provenance?.whyNow ?? (scrub(value.whyNow, 160) || null),
      scrub(value.detail, 160) || null, value.dependsOn);
    const duplicate = seen.get(id) ?? 0;
    seen.set(id, duplicate + 1);
    if (loadedIds.has(id)) {
      const state = stateOf.get(id);
      item.flags.push(state === 'landed' || state === 'dismissed' ? 'obsolete' : 'conflict');
    } else if (duplicate > 0) item.flags.push('conflict');
    else if (held) {
      proposalHolds.total++;
      const detail = text(value.detail);
      if (/^editable files total more than [0-9]{1,9} bytes at the landing tip$/.test(detail) ||
          detail === 'source files including context exceed 65536 bytes after test excerpts' ||
          detail === 'original files including context exceed 262144 bytes before excerpting') proposalHolds.sourceLimit++;
    }
    items.push(item);
  }

  const plans = events.filter(event => event.kind.startsWith('plan.')).sort((a, b) => b.ts - a.ts);
  const lastPlan = plans[0] ? { kind: plans[0].kind, category: plans[0].category, at: plans[0].ts } : null;
  const newest = Math.max(0, ...events.map(event => event.ts), input.planner?.finishedAt ?? 0);
  const outage = engine.state === 'backoff' || engine.state === 'error';
  const stale = newest > 0 && now - newest > planningStaleMs;
  const health: Planning['health'] = outage ? 'outage' : input.events === undefined && input.planner === null ? 'unknown' : stale ? 'stale' : 'fresh';

  const runnable = goals.filter(goal => goal.state === 'ready' && !goal.dismissed).length;
  const blocked = goals.filter(goal => goal.state === 'waiting').length;
  const held = items.filter(item => item.disposition === 'held').length;
  const skip = lastPlan?.kind === 'plan.skipped' ? lastPlan.category : null;
  const readiness: Planning['readiness'] = [];
  if (runnable > 0) readiness.push({ kind: 'runnable', count: runnable, detail: 'Goals are ready to run' });
  if (blocked > 0) readiness.push({ kind: 'dependency-blocked', count: blocked, detail: 'Goals wait for a dependency to land' });
  if (engine.active?.live && engine.active.goalId === 'planner') readiness.push({ kind: 'planning-active', count: null, detail: 'A planning attempt is running' });
  if (skip === 'cooldown' && !stale) readiness.push({ kind: 'cooldown', count: null, detail: 'Planner is waiting out its cooldown' });
  if (held > 0) readiness.push({ kind: 'needs-human', count: held, detail: 'Proposals are held for a human admission decision' });
  else if (skip === 'budget-exhausted' && !stale) readiness.push({ kind: 'cooldown', count: null, detail: 'Waiting for the rolling build allowance' });
  else if (skip === 'retry-pending' && !stale) readiness.push({ kind: 'cooldown', count: null, detail: 'Planning waits for unfinished work to retry' });
  else if (skip === 'escalations-pending') readiness.push({ kind: 'needs-human', count: null, detail: `Planning skipped: ${skip}` });
  if (engine.paused) readiness.push({ kind: 'paused', count: null, detail: 'The engine is paused' });
  const exhausted = skip === 'empty-pass-limit' || (input.planner?.emptyPasses ?? 0) >= 3;
  if (exhausted) readiness.push({ kind: 'exhausted', count: input.planner?.emptyPasses ?? null, detail: 'Planner stopped after empty passes for this direction' });
  if (health === 'unknown' || health === 'outage' || stale || readiness.length === 0) {
    readiness.push({ kind: 'unknown', count: null,
      detail: health === 'outage' ? 'The engine or a provider is unavailable' : stale ? 'Planning records are stale' : 'No planning evidence explains the queue' });
  }

  const ambition = mission.ambition.state;
  let recommendation: Planning['recommendation'] = { kind: 'none', reason: 'No demonstrated gap; an empty queue alone is not a request for work' };
  if (ambition === 'absent' || ambition === 'empty') recommendation = { kind: 'supply-ambition', reason: 'The approved ambition is missing' };
  else if (hillsState === 'absent' || hillsState === 'empty') recommendation = { kind: 'supply-hills', reason: 'No hills are defined to direct proposals' };
  else if (exhausted && health === 'fresh' && runnable === 0 && blocked === 0 && held === 0 && !engine.paused && !engine.active?.live) {
    recommendation = { kind: 'supply-goals', reason: 'Planning is exhausted with nothing runnable; a goal, hill or ambition change is needed' };
  }
  return { health, readiness, recommendation, proposalHolds, items: items.slice(0, planningItemCap), omitted: Math.max(0, items.length - planningItemCap), lastPlan };
}

const learningRecordCap = 200;
export const emptyLearning = (state: SourceState = 'unknown'): Learning => ({ state, items: [], skipped: 0, truncated: false });

function learningStrings(value: unknown, count: number, cap: number): string[] {
  return (Array.isArray(value) ? value : []).slice(0, count).map(item => scrub(item, cap)).filter(item => item !== '');
}

// Groups repeated deliveries of one run id, then runs of one (target, hypothesis id), so each hypothesis counts once.
export function buildLearning(targetId: string, raw: unknown, goalIds: ReadonlySet<string> = new Set(), state: SourceState = 'present'): Learning {
  if (state !== 'present' && state !== 'empty') return emptyLearning(state);
  if (!Array.isArray(raw)) return emptyLearning('malformed');
  const truncated = raw.length > learningRecordCap;
  let skipped = 0;
  const runs = new Map<string, { run: LearningRun; source: Json; ingested: number }>();
  for (const entry of raw.slice(0, learningRecordCap)) {
    const source = record(entry);
    const id = text(source.id);
    const hypothesisId = text(source.hypothesisId);
    if (!idPattern.test(id) || !idPattern.test(hypothesisId)) { skipped++; continue; }
    const status = text(source.status);
    const completedAt = status === 'completed' ? when(source.completedAt) : null;
    const result = ['supported', 'refuted', 'inconclusive'].includes(text(source.result)) ? text(source.result) as LearningResult : null;
    const backed = learningStrings(source.evidence, 10, 80).length > 0;
    const counted = status === 'completed' && completedAt !== null && result !== null && backed;
    const run: LearningRun = { id, completedAt, result: status === 'completed' ? result : null, counted };
    const ingested = when(source.ingestedAt) ?? 0;
    const key = `${hypothesisId}\u0000${id}`;
    const previous = runs.get(key);
    if (!previous || ingested >= previous.ingested) runs.set(key, { run, source, ingested });
  }
  const groups = new Map<string, { run: LearningRun; source: Json; ingested: number }[]>();
  for (const entry of runs.values()) {
    const hypothesisId = text(entry.source.hypothesisId);
    groups.set(hypothesisId, [...groups.get(hypothesisId) ?? [], entry]);
  }
  const items = [...groups.entries()].map(([hypothesisId, entries]): LearningItem => {
    const time = (entry: typeof entries[number]) => entry.run.completedAt ?? entry.ingested;
    entries.sort((a, b) => time(b) - time(a));
    const counted = entries.filter(entry => entry.run.counted);
    const latest = (counted[0] ?? entries[0]).source;
    const results = new Set(counted.map(entry => entry.run.result));
    const tally = ['supported', 'refuted', 'inconclusive'].map(name => [name, counted.filter(entry => entry.run.result === name).length] as const).filter(([, n]) => n > 0);
    const conflict = results.size > 1 ? `Runs disagree: ${tally.map(([name, n]) => `${n} ${name}`).join(', ')}.` : null;
    const stage: LearningStage = counted.length > 0 ? 'tested'
      : entries.some(entry => text(entry.source.status) === 'completed') ? 'unconfirmed'
      : entries.some(entry => ['running', 'started', 'in-progress'].includes(text(entry.source.status))) ? 'unfinished' : 'proposed';
    const goalId = text(latest.goalId);
    const gaps: string[] = [];
    if (stage === 'unconfirmed') gaps.push('Completed without a valid result, completion time or supporting records, so it is not counted.');
    const baseline = scrub(latest.baseline, 300) || null;
    if (stage === 'tested' && baseline === null) gaps.push('Baseline is not recorded.');
    if (goalId === '' || !goalIds.has(goalId)) gaps.push('Goal is not known.');
    return {
      key: `${targetId}:${hypothesisId}`, targetId: tidy(targetId), hypothesisId, goalId: goalIds.has(goalId) ? goalId : null,
      hypothesis: scrub(latest.hypothesis, 300), baseline, experiment: scrub(latest.experiment, 300) || null,
      observations: learningStrings(latest.observations, 5, 200), stage,
      result: stage === 'tested' ? (conflict ? 'inconclusive' : counted[0].run.result) : null, conflict,
      supporting: [...new Set(counted.flatMap(entry => learningStrings(entry.source.evidence, 10, 80)))].slice(0, 10),
      decision: scrub(latest.decision, 300) || null, completedAt: counted[0]?.run.completedAt ?? null,
      runs: entries.map(entry => entry.run), gaps,
    };
  }).sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0));
  return { state: raw.length === 0 ? 'empty' : 'present', items, skipped, truncated };
}

async function readLearning(state: string, targetId: string, goalIds: ReadonlySet<string>): Promise<Learning> {
  const path = join(state, 'experiments.json');
  const meta = await lstat(path).catch(() => undefined);
  if (!meta) return emptyLearning('absent');
  if (meta.isSymbolicLink()) return emptyLearning('symlink');
  if (!meta.isFile()) return emptyLearning('unreadable');
  if (meta.size > documentCap) return emptyLearning('oversize');
  try {
    const raw = await readJson(path, true);
    return buildLearning(targetId, raw, goalIds, Array.isArray(raw) && raw.length === 0 ? 'empty' : 'present');
  } catch {
    return emptyLearning('malformed');
  }
}

async function runStatusInner({ store, state, manifest }: TargetRun, id: string, name: string): Promise<RunStatus> {
  const [{ goals: configured, skipped }, admitted, failureState, allLandings, files] = await Promise.all([
    stage('Goal manifest is unreadable', loadGoals(manifest)),
    stage('Goal state is unreadable', readJson(join(state, 'admitted.json'), true)),
    stage('Goal state is unreadable', readJson(join(state, 'failures.json'), true)),
    stage('Target repository is unreadable', readLog(store)),
    readFiles(state),
  ]);
  if (admitted !== undefined && !Array.isArray(admitted)) throw new Error('Goal manifest is invalid');
  const landings = allLandings.filter(landing => !landing.reversal);
  const failures = record(failureState);
  const seen = new Set<string>();
  const loaded = [...configured, ...(admitted ?? []).map((goal): LoadedGoal => ({ goal: record(goal), origin: 'admitted' }))]
    .filter(({ goal }) => !seen.has(text(goal.id)) && seen.add(text(goal.id)));

  const events = files.events;
  const pending = new Map(pendingApprovals(events).map(approval => [approval.goalId, approval]));
  for (const landing of landings) {
    const match = events.find(event => isLanded(event) && event.firstTry !== null
      && (landing.full.startsWith(event.commit!) || event.commit!.startsWith(landing.commit)));
    if (match) landing.firstTry = match.firstTry;
  }
  const byGoal = new Map<string, RawLanding[]>();
  for (const landing of landings) byGoal.set(landing.goal, [...byGoal.get(landing.goal) ?? [], landing]);
  // A landing counts when its contract matches. Landings without a hash predate contract hashes and match by id.
  const landingOf = new Map<string, RawLanding>();
  const revised = new Set<string>();
  for (const { goal, markdownHash } of loaded) {
    const id = text(goal.id);
    const candidates = byGoal.get(id) ?? [];
    const hashes = markdownHash ? [markdownHash] : jsonContractHashes(goal);
    const match = candidates.find(landing => landing.contractHash === null || hashes.includes(landing.contractHash));
    if (match) landingOf.set(id, match);
    else if (candidates.length > 0) revised.add(id);
  }
  const goals = loaded.map(({ goal }): GoalStatus => {
    const id = text(goal.id);
    const landed = landingOf.get(id);
    const failure = record(Object.hasOwn(failures, id) ? failures[id] : undefined);
    const failedRuns = count(failure.count);
    const limit = count(goal.maxAttempts) || 2;
    const dismissed = files.dismissed.has(id);
    const retryRequested = files.retry.has(id);
    const awaiting = pending.get(id);
    const blocked = Array.isArray(goal.dependsOn) && goal.dependsOn.some(dependency => !landingOf.has(String(dependency)));
    return { id: tidy(id), title: tidy(text(goal.title)), commit: landed?.commit ?? null, failures: failedRuns,
      reason: !landed && failedRuns > 0 ? tidy(failureCategory(failure.reason)) : null,
      revised: revised.has(id), dismissed, retryRequested,
      state: landed ? 'landed' : dismissed ? 'dismissed' : awaiting ? 'awaiting-approval'
        : files.active?.live && files.active.goalId === id ? 'running'
        : !retryRequested && files.escalationIds.has(id) ? 'escalated'
        : failedRuns >= limit && !retryRequested ? 'parked' : blocked ? 'waiting' : failedRuns > 0 && !retryRequested ? 'failed' : 'ready' };
  });

  const titles = new Map(goals.map(goal => [goal.id, goal]));
  const open = (goalId: string) => titles.get(goalId)?.state !== 'landed' && !files.dismissed.has(goalId) && !files.retry.has(goalId);
  const needsYou: NeedsYou[] = [];
  const dependencies = new Set(loaded.flatMap(({goal}, index) =>
    goals[index].state === 'waiting' && Array.isArray(goal.dependsOn) ? goal.dependsOn : []));
  // Classify from filenames first. Spend the bounded detail reads on open
  // escalations, with any waiting dependencies ahead of unrelated work.
  const outstanding = [...files.escalationIds].filter(key => open(key) && titles.get(key)?.state !== 'running')
    .sort((a,b) => Number(dependencies.has(b)) - Number(dependencies.has(a)));
  const escalations = (await Promise.all(outstanding.slice(0,20).map(async key =>
    readEscalation(key, await soft(join(state, 'escalations', key+'.json'))))))
    .sort((a,b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  for (const escalation of escalations) {
    needsYou.push({ target: id, goalId: escalation.goalId, title: titles.get(escalation.goalId)?.title ?? escalation.goalId,
      kind: 'escalation', category: escalation.category, reason: escalation.reason, updatedAt: escalation.updatedAt,
      attempts: escalation.attempts.length, approval: null });
  }
  for (const goal of goals) {
    if (goal.state !== 'parked' || !open(goal.id) || files.escalationIds.has(goal.id)) continue;
    needsYou.push({ target: id, goalId: goal.id, title: goal.title, kind: 'parked', category: 'parked', reason: goal.reason ?? '',
      updatedAt: null, attempts: goal.failures, approval: null });
  }
  const approvals = [...pending.values()].filter(approval => {
    const decision = files.approvals.get(approval.goalId);
    const answered = decision?.expectedAttemptId === approval.attemptId && decision.expectedCommit === approval.commit;
    return !answered && !files.dismissed.has(approval.goalId) && titles.get(approval.goalId)?.state !== 'landed';
  });
  for (const approval of approvals) {
    needsYou.push({ target: id, goalId: approval.goalId, title: titles.get(approval.goalId)?.title ?? approval.goalId,
      kind: 'approval', category: 'approval', reason: 'Waiting for your decision on a verified candidate.',
      updatedAt: approval.requestedAt, attempts: 0, approval: { attemptId: approval.attemptId, commit: approval.commit } });
  }
  for (const item of needsYou) {
    if (item.kind !== 'approval' && dependencies.has(item.goalId)) item.blocksWork = true;
  }
  // Preserve decisions even when many older goals are parked.
  const decisionHistoryLimited = files.limited || outstanding.length > escalations.length || needsYou.length > listCap;
  needsYou.sort((a,b)=> Number(b.kind==='approval')-Number(a.kind==='approval') ||
    Number(!!b.blocksWork)-Number(!!a.blocksWork));
  needsYou.splice(listCap);

  const now = Date.now();
  const ready = goals.filter(goal => goal.state === 'ready' && !goal.dismissed).length;
  const active = files.active;
  const request = active && pending.get(active.goalId);
  const answered = request && request.attemptId === active.attemptId &&
    files.approvals.get(request.goalId)?.expectedAttemptId === request.attemptId &&
    files.approvals.get(request.goalId)?.expectedCommit === request.commit;
  const engine: Engine = {
    state: engineState(files.active, files.paused !== null, files.draining !== null, files.providers, needsYou.length, ready, now),
    paused: files.paused, draining: files.draining,
    active: answered && active?.phase === 'awaiting-approval' ? {...active,phase:'decision-recorded'} : active,
    providers: files.providers,
    events: events.slice(-feedEvents).reverse(),
  };
  const landed = goals.filter(goal => goal.state === 'landed').length;
  const stats = summarize(events, goals, landed);
  const mission = await readMission({
    id, manifest, state, loaded, goals, landingOf, now, skipped, events: events.length,
    admitted: admitted === undefined ? undefined : admitted.length, failures: failureState === undefined ? undefined : Object.keys(failures).length,
    landings: landings.length,
  }).catch(() => emptyMission(id, now));
  const planning = await Promise.all([readPlanningEvents(state), soft(join(state, 'proposals.json')), readPlanner(state)])
    .then(([planningEvents, proposals, planner]) => buildPlanning({ now, loaded, goals, proposals, events: planningEvents, planner, engine, mission }))
    .catch(emptyPlanning);
  const evidence = buildEvidence(events, files.eventsTruncated, allLandings, landingOf);
  const declarations = loaded.slice(0, goalFilesCap).map(({ goal }, index): CapabilityDeclaration => {
    const declared = scrub(goal.capability, 80);
    const aliases = Array.isArray(goal.aliases) ? goal.aliases.slice(0, 8).map(alias => scrub(alias, 64)).filter(alias => alias !== '') : [];
    return { goalId: goals[index].id, title: goals[index].title, name: declared === '' ? null : declared, aliases };
  });
  return {
    id, name, error: null, identity: await readIdentity(manifest), notices: skipped > 0 ? [`${skipped} goal ${skipped === 1 ? 'file was' : 'files were'} skipped`] : [],
    goals, landings: landings.slice(0, 12).map(publicLanding), engine, stats, friction: frictionSummary(stats, files.active, now), needsYou,
    decisionHistoryLimited, escalations, approvals, mission, evidence, capabilities: buildCapabilities(id, declarations, evidence), planning,
    learning: await readLearning(state, id, new Set(goals.map(goal => goal.id))).catch(() => emptyLearning('unreadable')),
  };
}

// T3 and the worker share the native action format. A filename alone cannot resolve an alert.
async function actions<T>(directory: string, parse: (value: unknown, id: string) => T) {
  const entries = new Map<string,T>();
  const ids = await listJson(directory);
  await Promise.all(ids.slice(0,listCap).map(async id => {
    const value = await soft(join(directory, id + '.json'));
    try { entries.set(id, parse(value, id)); } catch { /* Malformed or already consumed. */ }
  }));
  return { entries, limited: ids.length > listCap };
}

async function readFiles(state: string) {
  const [active, pausedFile, drainFile, health, events, escalationIds, dismissed, retry, approvals] = await Promise.all([
    soft(join(state, 'active-attempt.json')), soft(join(state, 'paused.json')), soft(join(state, 'drain.json')),
    soft(join(state, 'provider-health.json')), readEventWindow(state), listJson(join(state, 'escalations')),
    actions(join(state, 'dismissed'), parseDismissRecord), actions(join(state, 'retry-requests'), parseRetryRequest),
    actions(join(state, 'approvals'), parseApprovalRecord),
  ]);
  const paused = pausedFile === undefined ? null : { at: when(record(pausedFile).pausedAt), reason: scrub(record(pausedFile).reason) || null };
  const draining = drainFile === undefined ? null : { at: when(record(drainFile).requestedAt) };
  return {
    active: active === undefined ? null : readActive(active), paused, draining, providers: readProviders(health), events: events.events,
    eventsTruncated: events.truncated, escalationIds: new Set(escalationIds),
    limited: dismissed.limited || retry.limited || approvals.limited,
    dismissed: dismissed.entries, retry: retry.entries, approvals: approvals.entries,
  };
}

function timeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out reading target')), targetTimeoutMs); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export async function runStatus(target: TargetRun, id: string): Promise<RunStatus> {
  const name = tidy(basename(target.store).replace(/\.git$/, ''));
  try {
    return await timeout(runStatusInner(target, id, name));
  } catch (error) {
    // Only fixed messages reach the page, never paths or Git output.
    const message = targetErrors.has((error as Error)?.message) ? (error as Error).message : 'Target status is unavailable';
    return {
      id, name, error: message, notices: [], goals: [], landings: [], engine: emptyEngine('error'),
      stats: { landed: 0, firstTry: 0, firstTryKnown: 0, firstTryRate: null, failures: [], phaseDurations: [] }, friction: { ...emptyFriction }, needsYou: [], escalations: [], approvals: [],
      mission: emptyMission(id, Date.now()), evidence: emptyEvidence(), capabilities: [], planning: emptyPlanning(), learning: emptyLearning(),
    };
  }
}

// Ids are the target's name, with a suffix when two targets share one.
export function targetIds(targets: readonly TargetRun[]): string[] {
  const used = new Map<string, number>();
  return targets.map(target => {
    const name = tidy(basename(target.store).replace(/\.git$/, '')).replace(/[^A-Za-z0-9._-]/g, '-') || 'target';
    const seen = used.get(name) ?? 0;
    used.set(name, seen + 1);
    return seen === 0 ? name : `${name}-${seen + 1}`;
  });
}

function triage(runs: RunStatus[]): Triage {
  const known = runs.reduce((total, run) => total + run.stats.firstTryKnown, 0);
  const firstTry = runs.reduce((total, run) => total + run.stats.firstTry, 0);
  const items = runs.flatMap(run => run.needsYou).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return {
    engines: runs.length,
    activeEngines: runs.filter(run => run.engine.state === 'active' || run.engine.state === 'draining').length,
    landed: runs.reduce((total, run) => total + run.stats.landed, 0),
    firstTryRate: known ? firstTry / known : null,
    needsYou: items.length, items: items.slice(0, listCap),
  };
}

export async function collectStatus(repo: string, targets: readonly TargetRun[] = []): Promise<Status> {
  const ids = targetIds(targets);
  const [repoState, settled, log] = await Promise.all([
    repoStatus(repo), Promise.allSettled(targets.map((target, index) => runStatus(target, ids[index]))),
    git(repo, ['log', '-80', `--format=${landingFormat}`]),
  ]);
  // runStatus already contains its own failures, so a rejection here is a defect that must still stay on one card.
  const runs = settled.map((result, index) => result.status === 'fulfilled' ? result.value : {
    id: ids[index], name: ids[index], error: 'Target status is unavailable', notices: [], goals: [], landings: [],
    engine: emptyEngine('error'), stats: { landed: 0, firstTry: 0, firstTryKnown: 0, firstTryRate: null, failures: [], phaseDurations: [] },
    friction: { ...emptyFriction }, needsYou: [], escalations: [], approvals: [], mission: emptyMission(ids[index], Date.now()), evidence: emptyEvidence(), capabilities: [],
    planning: emptyPlanning(), learning: emptyLearning(),
  });
  const now = Date.now();
  return {
    host: hostname(), time: now, generatedAt: new Date(now).toISOString(), load: loadavg(), repo: repoState, runs,
    landings: readLandings(log).slice(0, 12).map(publicLanding), triage: triage(runs),
  };
}

export async function collectDetail(targets: readonly TargetRun[], status: Status, targetId: string, goalId: string): Promise<Detail | undefined> {
  const index = status.runs.findIndex(candidate => candidate.id === targetId);
  const target = targets[index];
  const found = status.runs[index];
  if (!target || !found || !idPattern.test(goalId)) return undefined;
  const goal = found.goals.find(candidate => candidate.id === goalId);
  const escalation = found.escalations.find(candidate => candidate.goalId === goalId) ?? null;
  const approval = found.approvals.find(candidate => candidate.goalId === goalId) ?? null;
  if (!goal && !escalation && !approval) return undefined;
  const events = (await readEvents(target.state)).filter(event => event.goalId === goalId).slice(-30).reverse();
  return {
    target: found.id, goal: goalId, title: goal?.title ?? goalId, state: goal?.state ?? 'unknown', reason: goal?.reason ?? null,
    escalation, approval, events,
  };
}

async function git(repo: string, args: string[]): Promise<string> {
  // Optional locks stay off so a status read never contends with a running queue.
  const { stdout } = await run('git', ['-C', repo, ...args], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: documentCap, timeout: 5000,
  });
  return stdout.trimEnd();
}

async function repoStatus(repo: string): Promise<Status['repo']> {
  const [branch, head, changes, ahead] = await Promise.all([
    git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(repo, ['log', '-1', '--format=%h%x1f%s%x1f%ct']),
    git(repo, ['status', '--porcelain']),
    git(repo, ['rev-list', '--count', '@{upstream}..HEAD']).then(Number, () => null),
  ]);
  const [commit, subject, time] = head.split('\x1f');
  return {
    branch, commit, subject: tidy(subject ?? ''), time: Number(time) * 1000, ahead,
    changes: changes === '' ? 0 : changes.split('\n').length,
  };
}
