import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isCounted, type FailureCategory } from './native_failures.ts';
import { goalHash, targetGoalHash } from './native_contracts.ts';
import { boundInferenceUsage, sanitizeSummary } from './native_events.ts';
import { landedGoalIds, readLandings } from './native_landings.ts';
import type { GitRunner, Landing, LandingHistory } from './native_landings.ts';
import { loadMarkdownGoals } from './native_markdown_goals.ts';
import type { MarkdownGoal } from './native_markdown_goals.ts';
import {
  isCommitId, isGoalId, isRecord, parseEventLines, pendingApprovals, readEvents, readJsonFile, stateFiles,
} from './native_operator_state.ts';
import type { EventRecord, PendingApproval } from './native_operator_state.ts';

import { parseApprovalRecord, parseRetryRequest, readDrain, readPause } from './native_actions.ts';

export { readEvents } from './native_operator_state.ts';

// A goal as the operator sees it, whether it came from a Markdown goal file or a JSON manifest entry.
export type StatusGoal = Readonly<{
  id: string;
  title: string;
  priority: number;
  dependsOn: readonly string[];
  contractHashes: readonly string[];
  approval: 'auto' | 'human';
  maxAttempts?: number;
  hill?: string;
  source: string;
}>;
export type InvalidGoalSource = Readonly<{ file: string; id: string; error: string }>;
export type StatusGoals = Readonly<{ goals: readonly StatusGoal[]; invalid: readonly InvalidGoalSource[]; error?: string }>;

// The legacy engine hashes the JSON of the target goal with this exact key order.
export { targetGoalHash as legacyContractHash } from './native_contracts.ts';

function fromMarkdown(goal: MarkdownGoal): StatusGoal {
  return Object.freeze({
    id: goal.id, title: goal.title, priority: goal.priority, dependsOn: goal.dependsOn, contractHashes: Object.freeze([goal.contractHash]),
    approval: goal.approval, ...(goal.maxAttempts === undefined ? {} : { maxAttempts: goal.maxAttempts }),
    ...(goal.hill === undefined ? {} : { hill: goal.hill }), source: goal.file,
  });
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? value : undefined;
}

function checkList(value: unknown): { args: string[]; expectedOutput: string }[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const checks = value.map(item => isRecord(item) && stringList(item.args) && typeof item.expectedOutput === 'string'
    ? { args: item.args as string[], expectedOutput: item.expectedOutput } : undefined);
  return checks.every(check => check !== undefined) ? checks as { args: string[]; expectedOutput: string }[] : undefined;
}

export function jsonContractHashes(entry: Readonly<Record<string, unknown>>): readonly string[] {
  const { id, ambitionId, title, body, language } = entry;
  const editableFiles = stringList(entry.editableFiles);
  const contextFiles = stringList(entry.contextFiles);
  const checks = checkList(entry.checks);
  if (typeof id !== 'string' || typeof ambitionId !== 'string' || typeof title !== 'string' ||
    typeof body !== 'string' || !editableFiles || !contextFiles || !checks) return [];
  const goal = { id, ambitionId, title, body, editableFiles, contextFiles, checks };
  if (language === 'typescript' || language === 'go') return [goalHash({ ...goal, language })];
  return language === undefined ? [targetGoalHash(goal), goalHash({ ...goal, language: 'typescript' })] : [];
}

// Reads a JSON manifest leniently: status only needs ids, titles, and dependencies, so it never rejects a manifest the
// engine would accept. Entries without an id are reported as invalid.
function fromManifest(path: string): StatusGoals {
  const value = readJsonFile(path, 4 * 1024 * 1024);
  if (value === undefined) return Object.freeze({ goals: [], invalid: [], error: `goals source not found: ${path}` });
  const list = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.goals) ? value.goals : undefined;
  if (!list) return Object.freeze({ goals: [], invalid: [], error: `manifest has no goals list: ${path}` });
  const goals: StatusGoal[] = [];
  const invalid: InvalidGoalSource[] = [];
  list.forEach((entry, index) => {
    if (!isRecord(entry) || !isGoalId(entry.id)) {
      invalid.push(Object.freeze({ file: path, id: `#${index}`, error: 'goal entry needs a valid id' }));
      return;
    }
    const hashes = jsonContractHashes(entry);
    goals.push(Object.freeze({
      id: entry.id, title: typeof entry.title === 'string' ? entry.title : entry.id,
      priority: typeof entry.priority === 'number' ? entry.priority : 0,
      dependsOn: Object.freeze(stringList(entry.dependsOn) ?? []), contractHashes: Object.freeze(hashes),
      approval: entry.approval === 'human' || entry.approval === 'required' ? 'human' : 'auto',
      ...(typeof entry.maxAttempts === 'number' ? { maxAttempts: entry.maxAttempts } : {}),
      ...(typeof entry.ambitionId === 'string' ? { hill: entry.ambitionId } : {}), source: path,
    }));
  });
  return Object.freeze({ goals: Object.freeze(goals), invalid: Object.freeze(invalid) });
}

// Accepts a directory of Markdown goals or a `.json` manifest. Never throws for a missing or unreadable source.
export function loadStatusGoals(source: string): StatusGoals {
  try {
    const info = lstatSync(source, { throwIfNoEntry: false });
    if (!info) return Object.freeze({ goals: [], invalid: [], error: `goals source not found: ${source}` });
    if (info.isFile()) return fromManifest(source);
    const set = loadMarkdownGoals(source);
    return Object.freeze({
      goals: Object.freeze(set.goals.map(fromMarkdown)),
      invalid: Object.freeze(set.invalid.map(entry => Object.freeze({ file: entry.file, id: entry.id, error: entry.error }))),
    });
  } catch (error) {
    return Object.freeze({ goals: [], invalid: [], error: error instanceof Error ? error.message : String(error) });
  }
}

export function loadRunGoals(stateDir: string, source?: string): StatusGoals {
  const configured: StatusGoals = source ? loadStatusGoals(source) : { goals: [], invalid: [] };
  const path = join(stateDir, 'admitted.json');
  if (!lstatSync(path, { throwIfNoEntry: false })) return configured;
  const admitted = loadStatusGoals(path);
  const known = new Set(configured.goals.map(goal => goal.id));
  return {
    goals: [...configured.goals, ...admitted.goals.filter(goal => !known.has(goal.id) && known.add(goal.id))],
    invalid: [...configured.invalid, ...admitted.invalid],
    error: [configured.error, admitted.error].filter(Boolean).join('; ') || undefined,
  };
}

export type ActiveAttempt = Readonly<{
  pid: number;
  goalId: string;
  attemptId: string;
  attemptNumber: number;
  strategy?: string;
  phase?: string;
  provider?: string;
  model?: string;
  startedAt: string;
  updatedAt: string;
  baseCommit?: string;
  state: 'running' | 'stale';
}>;

export type ProcessProbe = (pid: number) => boolean;

// Signal 0 checks for existence without touching the process. EPERM means it exists but belongs to someone else.
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isRecord(error) && error.code === 'EPERM';
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function parseActiveAttempt(value: unknown, isAlive: ProcessProbe): ActiveAttempt | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined;
  const { pid, goalId, attemptId, attemptNumber, startedAt, updatedAt } = value;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || !isGoalId(goalId) || typeof attemptId !== 'string' ||
    typeof startedAt !== 'string' || typeof updatedAt !== 'string') return undefined;
  if (attemptNumber !== undefined && (typeof attemptNumber !== 'number' || !Number.isSafeInteger(attemptNumber) || attemptNumber <= 0)) return undefined;
  const optional = Object.fromEntries((['strategy', 'phase', 'provider', 'model'] as const)
    .flatMap(key => optionalString(value[key]) ? [[key, value[key]]] : []));
  return Object.freeze({
    pid, goalId, attemptId, attemptNumber: attemptNumber ?? 1, ...optional, startedAt, updatedAt,
    ...(isCommitId(value.baseCommit) ? { baseCommit: value.baseCommit } : {}), state: isAlive(pid) ? 'running' : 'stale',
  });
}

export type ProviderStatus = Readonly<{
  name: string;
  status: 'ok' | 'degraded' | 'down';
  consecutiveFailures: number;
  backoffUntil?: string;
  lastCategory?: string;
  backingOff: boolean;
}>;

export function parseProviderHealth(value: unknown, now: Date): ProviderStatus[] {
  if (!isRecord(value) || !isRecord(value.providers)) return [];
  return Object.entries(value.providers).sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, entry]) => {
    if (!isRecord(entry) || (entry.status !== 'ok' && entry.status !== 'degraded' && entry.status !== 'down')) return [];
    const backoffUntil = optionalString(entry.backoffUntil);
    const until = backoffUntil ? Date.parse(backoffUntil) : Number.NaN;
    return [Object.freeze({
      name, status: entry.status, consecutiveFailures: typeof entry.consecutiveFailures === 'number' && Number.isFinite(entry.consecutiveFailures) ? entry.consecutiveFailures : 0,
      ...(backoffUntil ? { backoffUntil } : {}), ...(optionalString(entry.lastCategory) ? { lastCategory: entry.lastCategory as string } : {}),
      backingOff: Number.isFinite(until) && until > now.getTime(),
    })];
  });
}

export type GoalState = 'landed' | 'dismissed' | 'awaiting-approval' | 'escalated' | 'running' | 'parked' | 'blocked' | 'ready';
export type NeedsYouKind = 'approval' | 'escalated' | 'needs-human' | 'parked' | 'invalid-goal' | 'stale-attempt' | 'paused';
export type NeedsYouItem = Readonly<{ kind: NeedsYouKind; goalId?: string; summary: string; command: string; retryResetsFailures?: true; countedFailures?: number; gitTimeout?: true; workspaceObservation?: string }>;

const operatorCommands = Object.freeze({
  approve: (goalId: string, attemptId: string, commit: string) => `maxxing approve STATE ${goalId} --attempt ${attemptId} --commit ${commit}`,
  retry: (goalId: string) => `maxxing retry STATE ${goalId} --guidance "<hint for the next attempt>"`,
  dismiss: (goalId: string) => `maxxing dismiss STATE ${goalId}`,
  resume: () => 'maxxing resume STATE',
  run: () => 'Restart the engine with the same target, state directory, and queue',
  edit: (file: string) => `$EDITOR ${file}`,
});

export type InferenceUsageSummary = Readonly<{
  calls: number; knownTokenCalls: number; unknownTokenCalls: number; fallbacks: number; malformed: number;
  tokens: Readonly<{ input: number; cachedInput: number; output: number; reasoning: number }>;
}>;

// Unknown (null) token counts add nothing to totals; a call with any unknown count is tallied as unknown.
export function summarizeInferenceUsage(events: readonly EventRecord[]): InferenceUsageSummary {
  let calls = 0, known = 0, fallbacks = 0, malformed = 0, input = 0, cachedInput = 0, output = 0, reasoning = 0;
  const add = (total: number, value: number | null) => Math.min(Number.MAX_SAFE_INTEGER, total + (value ?? 0));
  for (const event of events) {
    if (event.kind !== 'inference.usage') continue;
    try {
      const { usage, fallback } = boundInferenceUsage((event as { inference?: unknown }).inference);
      calls++;
      if (fallback) fallbacks++;
      if (usage.inputTokens !== null && usage.cachedInputTokens !== null && usage.outputTokens !== null) known++;
      input = add(input, usage.inputTokens);
      cachedInput = add(cachedInput, usage.cachedInputTokens);
      output = add(output, usage.outputTokens);
      reasoning = add(reasoning, usage.reasoningTokens ?? null);
    } catch {
      malformed++;
    }
  }
  return Object.freeze({ calls, knownTokenCalls: known, unknownTokenCalls: calls - known, fallbacks, malformed,
    tokens: Object.freeze({ input, cachedInput, output, reasoning }) });
}

export type LastProviderFailure = Readonly<{
  goalId: string;
  category: 'provider-outage' | 'network' | 'rate-limit';
  phase: 'building' | 'reviewing' | 'unknown';
}>;

const providerFailureCategories: ReadonlySet<string> = new Set(['provider-outage', 'network', 'rate-limit']);
const attemptPhases: Readonly<Record<string, 'building' | 'reviewing'>> = {
  'Attempt phase: building': 'building',
  'Attempt phase: reviewing': 'reviewing',
};

// The last terminal attempt event decides, unless a provider is still backing off: then the latest provider failure is retained.
// The phase is the latest one recorded for that attempt.
export function lastProviderFailure(events: readonly EventRecord[], providerBackingOff = false): LastProviderFailure | undefined {
  let index = events.length - 1;
  while (index >= 0 && events[index].kind !== 'attempt.failed' && events[index].kind !== 'attempt.succeeded') index--;
  if (index < 0) return undefined;
  const isProviderFailure = (event: EventRecord): boolean =>
    event.kind === 'attempt.failed' && Boolean(event.goalId && event.attemptId && event.category && providerFailureCategories.has(event.category));
  if (providerBackingOff && !isProviderFailure(events[index])) {
    while (index >= 0 && !isProviderFailure(events[index])) index--;
    if (index < 0) return undefined;
  }
  const failure = events[index];
  const { goalId, attemptId, category } = failure;
  if (failure.kind !== 'attempt.failed' || !goalId || !attemptId || !category || !providerFailureCategories.has(category)) return undefined;
  let phase: LastProviderFailure['phase'] = 'unknown';
  for (let i = index - 1; i >= 0; i--) {
    const event = events[i];
    if (event.goalId !== goalId || event.attemptId !== attemptId) continue;
    if (event.kind === 'attempt.failed' || event.kind === 'attempt.succeeded' || event.kind === 'attempt.started') break;
    if (event.kind === 'attempt.phase') {
      phase = Object.hasOwn(attemptPhases, event.summary) ? attemptPhases[event.summary] : 'unknown';
      break;
    }
  }
  return Object.freeze({ goalId, category: category as LastProviderFailure['category'], phase });
}

export type ResourceAdmissionReason = 'machine' | 'quota' | 'forecast';
export type ResourceAdmissionBlock = Readonly<{ goalId: string; reason?: ResourceAdmissionReason }>;

function admissionReason(summary: unknown): ResourceAdmissionReason | undefined {
  const match = typeof summary === 'string' ? /^(?:Attempt failed: budget-exhausted: )?Resource admission wait: (machine|quota|forecast)$/.exec(summary.trim()) : null;
  return match ? match[1] as ResourceAdmissionReason : undefined;
}

// Uncounted admission waits are never persisted as failures, so only the latest terminal attempt event can show one.
export function resourceAdmissionBlock(events: readonly EventRecord[]): ResourceAdmissionBlock | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind !== 'attempt.failed' && event.kind !== 'attempt.succeeded') continue;
    if (event.kind !== 'attempt.failed' || !event.goalId || event.category !== 'budget-exhausted') return undefined;
    const reason = admissionReason(event.summary);
    return Object.freeze({ goalId: event.goalId, ...(reason && { reason }) });
  }
  return undefined;
}

export type OperatorStatus = Readonly<{
  version: 1;
  generatedAt: string;
  git: Readonly<{ branch?: string; tip?: string; error?: string; rollbackTargets?: number }>;
  landed: Readonly<{ count: number; firstTry: number; firstTryRate: number | null; firstTryKnown?: number }>;
  inferenceUsage: InferenceUsageSummary;
  active?: ActiveAttempt;
  goals: Readonly<{
    total: number; landed: number; queued: number; ready: number; blocked: number; running: number; parked: number;
    escalated: number; dismissed: number; awaitingApproval: number; needsHuman: number; invalid: number;
  }>;
  goalStates: Readonly<Record<string, GoalState>>;
  readyFailures?: Readonly<Record<string, number>>;
  engine: Readonly<{ paused: boolean; pausedAt?: string; pauseReason?: string; draining: boolean }>;
  providers: readonly ProviderStatus[];
  lastProviderFailure?: LastProviderFailure;
  providerBlockingUnknown?: true;
  resourceAdmissionBlock?: ResourceAdmissionBlock;
  needsYou: readonly NeedsYouItem[];
  needsYouOverflow: number;
  warnings: readonly string[];
}>;

export type OperatorStatusInput = Readonly<{
  target: string;
  stateDir: string;
  goalsSource?: string;
  goals?: StatusGoals;
  now?: Date;
  isAlive?: ProcessProbe;
  git?: GitRunner;
  landings?: LandingHistory;
  needsYouLimit?: number;
}>;

function listGoalFiles(directory: string, suffix: string, warnings: string[], warning: string): Set<string> {
  try {
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (!info) return new Set();
    if (!info.isDirectory()) throw new Error('not a directory');
    return new Set(readdirSync(directory).filter(name => name.endsWith(suffix)).map(name => name.slice(0, -suffix.length)).filter(isGoalId));
  } catch {
    warnings.push(warning);
    return new Set();
  }
}

// Read-only: only well-formed requests count, and warnings never carry file contents, paths or error text.
function validRetryIds(stateDir: string, warnings: string[]): Set<string> {
  const directory = join(stateDir, stateFiles.retryRequests);
  const valid = new Set<string>();
  let names: string[];
  try {
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (!info) return valid;
    if (!info.isDirectory()) throw new Error('not a directory');
    names = readdirSync(directory);
  } catch {
    warnings.push('Invalid retry directory');
    return valid;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (!isGoalId(id)) continue;
    try {
      parseRetryRequest(readJsonFile(join(directory, name)), id, stateDir);
      valid.add(id);
    } catch {
      warnings.push(`Invalid retry request for ${id}`);
    }
  }
  return valid;
}

function safeRead<T>(warnings: string[], label: string, read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    warnings.push(`Invalid ${label}`);
    return fallback;
  }
}

function readFailureCounts(value: unknown): Map<string, Readonly<{ count: number; reason: string }>> {
  const failures = new Map<string, Readonly<{ count: number; reason: string }>>();
  if (!isRecord(value)) return failures;
  for (const [id, entry] of Object.entries(value)) {
    if (isRecord(entry) && typeof entry.count === 'number') failures.set(id, { count: entry.count, reason: typeof entry.reason === 'string' ? entry.reason : '' });
  }
  return failures;
}

function needsHumanProposals(value: unknown, warnings: string[]): Readonly<{ id: string; title: string }>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push('Invalid proposals.json');
    return [];
  }
  let invalid = false;
  const result: { id: string; title: string }[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      invalid = true;
      continue;
    }
    if (entry.reason !== 'needs-human') continue;
    if (!isGoalId(entry.id)) {
      invalid = true;
      continue;
    }
    result.push({ id: entry.id, title: typeof entry.title === 'string' ? entry.title : entry.id });
  }
  if (invalid) warnings.push('Invalid proposals.json');
  return result;
}

// The default park threshold matches the existing engine, which parks a goal after two failed attempts.
export const defaultMaxAttempts = 2;

function firstTryCounts(landings: readonly Landing[], events: readonly EventRecord[]): Readonly<{ count: number; firstTry: number; known: number }> {
  const byCommit = new Map(events.filter(event => event.kind === 'goal.landed' && event.commit).map(event => [event.commit, event.firstTry]));
  let firstTry = 0;
  let known = 0;
  for (const landing of landings) {
    const value = byCommit.get(landing.commit);
    if (typeof value !== 'boolean') continue;
    known++;
    if (value) firstTry++;
  }
  return { count: landings.length, firstTry, known };
}

// Builds a status snapshot from whatever is present. Every source is optional: a fresh state directory, a missing
// goals directory, or a broken repository becomes a warning instead of an exception.
export function buildOperatorStatus(input: OperatorStatusInput): OperatorStatus {
  const now = input.now ?? new Date();
  const warnings: string[] = [];
  const { stateDir } = input;
  const goalSet = input.goals ?? loadRunGoals(stateDir, input.goalsSource);
  if (goalSet.error) warnings.push(goalSet.error);
  const history = input.landings ?? readLandings(input.target, { ...(input.git ? { git: input.git } : {}) });
  if (history.error) warnings.push(history.error);
  if (history.truncated) warnings.push('landing history was truncated; older landings are not counted');
  const events = safeRead(warnings, 'events.jsonl', () => readEvents(stateDir), []);
  let active: ActiveAttempt | undefined;
  try {
    const heartbeat = readJsonFile(join(stateDir, stateFiles.activeAttempt));
    if (heartbeat !== undefined) {
      active = parseActiveAttempt(heartbeat, input.isAlive ?? processAlive);
      if (active === undefined) warnings.push('active-attempt.json: invalid heartbeat');
    }
  } catch {
    active = undefined;
    warnings.push('active-attempt.json: invalid heartbeat');
  }
  const paused = (() => {
    try {
      return readPause(stateDir);
    } catch {
      warnings.push('Invalid paused.json');
      return { pausedAt: 'unknown' };
    }
  })();
  const draining = (() => {
    try {
      return readDrain(stateDir) !== undefined;
    } catch {
      warnings.push('Invalid drain.json');
      return true;
    }
  })();
  let providers: ProviderStatus[] = [];
  const warningsBeforeHealth = warnings.length;
  let healthRows: Record<string, unknown> = {};
  try {
    const healthRoot = readJsonFile(join(stateDir, stateFiles.providerHealth));
    if (healthRoot !== undefined) {
      if (isRecord(healthRoot) && isRecord(healthRoot.providers)) healthRows = healthRoot.providers;
      providers = parseProviderHealth(healthRoot, now);
      if (!isRecord(healthRoot) || !isRecord(healthRoot.providers) || providers.length < Object.keys(healthRoot.providers).length) {
        warnings.push('Invalid provider-health.json');
      } else if (providers.some(provider => provider.backoffUntil !== undefined && !Number.isFinite(Date.parse(provider.backoffUntil)))) {
        warnings.push('Invalid provider-health.json');
      } else if (Object.values(healthRoot.providers).some(raw => isRecord(raw) && raw.consecutiveFailures !== undefined
        && !(typeof raw.consecutiveFailures === 'number' && Number.isFinite(raw.consecutiveFailures)))) {
        warnings.push('Invalid provider-health.json');
      } else if (Object.values(healthRoot.providers).some(raw => isRecord(raw) && raw.backoffUntil !== undefined
        && raw.backoffUntil !== null && (typeof raw.backoffUntil !== 'string' || raw.backoffUntil === ''))) {
        warnings.push('Invalid provider-health.json');
      } else if (providers.some(provider => {
        if (!provider.backingOff) return false;
        const raw = (healthRoot.providers as Record<string, unknown>)[provider.name];
        const category = isRecord(raw) ? raw.lastCategory : undefined;
        if (category === undefined || category === null) return false;
        return typeof category !== 'string' || (category !== ''
          && !(['provider-outage', 'rate-limit', 'network'] as readonly string[]).includes(category));
      })) {
        warnings.push('Invalid provider-health.json');
      }
    }
  } catch {
    warnings.push('Invalid provider-health.json');
  }
  let failures = new Map<string, Readonly<{ count: number; reason: string }>>();
  try {
    const failureRoot = readJsonFile(join(stateDir, stateFiles.failures));
    if (failureRoot !== undefined) {
      if (isRecord(failureRoot)) {
        failures = readFailureCounts(failureRoot);
        if (failures.size < Object.keys(failureRoot).length) warnings.push('Invalid failures.json');
      } else warnings.push('Invalid failures.json');
    }
  } catch {
    warnings.push('Invalid failures.json');
  }
  const proposals = safeRead(warnings, 'proposals.json', () => needsHumanProposals(readJsonFile(join(stateDir, stateFiles.proposals)), warnings), []);
  const retries = validRetryIds(stateDir, warnings);
  const dismissed = listGoalFiles(join(stateDir, stateFiles.dismissed), '.json', warnings, 'Invalid dismissed directory');
  const escalated = listGoalFiles(join(stateDir, stateFiles.escalations), '.json', warnings, 'Invalid escalations directory');
  const approvals = pendingApprovals(events);
  const approvalsDirectory = join(stateDir, stateFiles.approvals);
  const decisions = new Set<string>();
  let approvalsReadable = true;
  try {
    const info = lstatSync(approvalsDirectory, { throwIfNoEntry: false });
    if (info) {
      if (!info.isDirectory()) throw new Error('not a directory');
      const suffix = '.json';
      for (const name of readdirSync(approvalsDirectory)) {
        if (!name.endsWith(suffix)) continue;
        const id = name.slice(0, -suffix.length);
        if (isGoalId(id)) decisions.add(id);
      }
    }
  } catch {
    approvalsReadable = false;
    warnings.push('Invalid approvals directory');
  }

  const goals = goalSet.goals;
  const landedIds = landedGoalIds(history.landings, goals);
  const known = new Set(goals.map(goal => goal.id));
  const states: Record<string, GoalState> = {};
  for (const goal of goals) {
    const failure = failures.get(goal.id);
    const parked = failure !== undefined && failure.count >= (goal.maxAttempts ?? defaultMaxAttempts) && !retries.has(goal.id);
    const blocked = goal.dependsOn.some(dependency => !landedIds.has(dependency) || !known.has(dependency));
    // A landing whose verification handoff stopped keeps its counted failure and escalation until a retry or a passing verification clears them.
    const handoffHeld = landedIds.has(goal.id) && escalated.has(goal.id) && !retries.has(goal.id) && failure !== undefined &&
      Number.isSafeInteger(failure.count) && failure.count > 0 && failure.reason.startsWith(`Landing ${goal.id} `);
    states[goal.id] = handoffHeld ? 'escalated' : landedIds.has(goal.id) ? 'landed'
      : dismissed.has(goal.id) ? 'dismissed'
        : approvals.has(goal.id) ? 'awaiting-approval'
          : active?.state === 'running' && active.goalId === goal.id ? 'running'
            : escalated.has(goal.id) && !retries.has(goal.id) ? 'escalated'
              : parked ? 'parked'
                : blocked ? 'blocked' : 'ready';
  }
  const readyFailures: Record<string, number> = {};
  for (const [id, state] of Object.entries(states)) {
    const counted = failures.get(id)?.count;
    if (state === 'ready' && counted !== undefined && Number.isSafeInteger(counted) && counted > 0) readyFailures[id] = counted;
  }
  const count = (state: GoalState): number => Object.values(states).filter(value => value === state).length;
  const open = [...approvals.values()].filter(approval => states[approval.goalId] !== 'landed' && states[approval.goalId] !== 'dismissed');
  if (approvalsReadable) {
    for (const approval of open) {
      if (!decisions.has(approval.goalId)) continue;
      try {
        const record = parseApprovalRecord(readJsonFile(join(approvalsDirectory, `${approval.goalId}.json`)), approval.goalId);
        if (record.expectedAttemptId !== approval.attemptId || record.expectedCommit !== approval.commit) {
          warnings.push(`Stale approval decision for ${approval.goalId}`);
        }
      } catch {
        warnings.push(`Invalid approval decision for ${approval.goalId}`);
      }
    }
  }
  const awaiting = approvalsReadable ? open.filter(approval => !decisions.has(approval.goalId)) : [];
  const landedProposalIds = new Set(history.landings.map(landing => landing.goalId));
  const humanProposals = proposals.filter(proposal => !known.has(proposal.id) && !dismissed.has(proposal.id) && !landedProposalIds.has(proposal.id));
  const tally = {
    total: goals.length, landed: count('landed'), ready: count('ready'), blocked: count('blocked'), running: count('running'),
    parked: count('parked'), escalated: count('escalated'), dismissed: count('dismissed'), awaitingApproval: count('awaiting-approval'),
    needsHuman: count('awaiting-approval') + count('escalated') + humanProposals.length, invalid: goalSet.invalid.length,
  };

  const items = needsYouItems({ awaiting, goals, states, failures, humanProposals, invalid: goalSet.invalid, active, paused, events });
  const requested = input.needsYouLimit;
  const limit = requested === Infinity || (typeof requested === 'number' && Number.isInteger(requested) && requested >= 0) ? requested : 5;
  const first = firstTryCounts(history.landings, events);
  const rollbackTargets = new Set(history.rolledBack).size;
  const healthUnusable = warnings.slice(warningsBeforeHealth).includes('Invalid provider-health.json');
  const usableBackoff = providers.some(provider => {
    if (!provider.backingOff || provider.backoffUntil === undefined || !Number.isFinite(Date.parse(provider.backoffUntil))) return false;
    const raw = healthRows[provider.name];
    if (!isRecord(raw)) return false;
    const failuresCount = raw.consecutiveFailures;
    if (failuresCount !== undefined && !(typeof failuresCount === 'number' && Number.isFinite(failuresCount))) return false;
    const category = raw.lastCategory;
    return category === undefined || category === null || (typeof category === 'string'
      && (category === '' || (['provider-outage', 'rate-limit', 'network'] as readonly string[]).includes(category)));
  });
  const blockingKnown = usableBackoff || providers.some(provider =>
    provider.backingOff && provider.backoffUntil !== undefined && Number.isFinite(Date.parse(provider.backoffUntil)) && isRecord(healthRows[provider.name]));
  const providerFailure = healthUnusable && !usableBackoff ? undefined
    : lastProviderFailure(events, providers.some(provider => provider.backingOff));
  const admissionBlock = resourceAdmissionBlock(events);
  return Object.freeze({
    version: 1,
    generatedAt: now.toISOString(),
    git: Object.freeze({ ...(history.branch ? { branch: history.branch } : {}), ...(history.tip ? { tip: history.tip } : {}), ...(history.error ? { error: history.error } : {}), ...(rollbackTargets > 0 ? { rollbackTargets } : {}) }),
    landed: Object.freeze({ count: first.count, firstTry: first.firstTry, firstTryRate: first.known ? Math.round(1000 * first.firstTry / first.known) / 10 : null, ...(first.known > 0 && first.known < first.count ? { firstTryKnown: first.known } : {}) }),
    inferenceUsage: summarizeInferenceUsage(events),
    ...(active ? { active } : {}),
    goals: Object.freeze({ ...tally, queued: tally.ready + tally.blocked + tally.running + tally.parked }),
    goalStates: Object.freeze(states),
    ...(Object.keys(readyFailures).length ? { readyFailures: Object.freeze(readyFailures) } : {}),
    engine: Object.freeze({
      paused: paused !== undefined,
      ...(isRecord(paused) && typeof paused.pausedAt === 'string' ? { pausedAt: paused.pausedAt } : {}),
      ...(isRecord(paused) && typeof paused.reason === 'string' ? { pauseReason: paused.reason } : {}),
      draining,
    }),
    providers: Object.freeze(providers),
    ...(providerFailure ? { lastProviderFailure: providerFailure } : {}),
    ...(healthUnusable && !blockingKnown && lastProviderFailure(events) ? { providerBlockingUnknown: true as const } : {}),
    ...(admissionBlock ? { resourceAdmissionBlock: admissionBlock } : {}),
    needsYou: Object.freeze(items.slice(0, limit)),
    needsYouOverflow: Math.max(0, items.length - limit),
    warnings: Object.freeze(warnings),
  });
}

type NeedsYouInput = Readonly<{
  awaiting: readonly PendingApproval[];
  goals: readonly StatusGoal[];
  states: Readonly<Record<string, GoalState>>;
  failures: ReadonlyMap<string, Readonly<{ count: number; reason: string }>>;
  humanProposals: readonly Readonly<{ id: string; title: string }>[];
  invalid: readonly InvalidGoalSource[];
  active: ActiveAttempt | undefined;
  paused: unknown;
  events: readonly EventRecord[];
}>;

function countedFailures(input: NeedsYouInput, goalId: string): Readonly<{ countedFailures?: number }> {
  const count = input.failures.get(goalId)?.count;
  return count !== undefined && Number.isSafeInteger(count) && count > 0 ? { countedFailures: count } : {};
}

const gitTimeoutReason = /^Native Git: git (?:interpret-trailers|cat-file|config|diff-tree) failed \(timeout\/null\/SIGKILL; [0-9]+ stdout bytes, [0-9]+ stderr bytes\)$/;

function gitTimeout(input: NeedsYouInput, goalId: string): Readonly<{ gitTimeout?: true }> {
  const failure = input.failures.get(goalId);
  if (!failure || !Number.isSafeInteger(failure.count) || failure.count <= 0) return {};
  return typeof failure.reason === 'string' && gitTimeoutReason.test(failure.reason) && !failure.reason.includes('\n') ? { gitTimeout: true } : {};
}

function workspaceObservation(input: NeedsYouInput, goalId: string): Readonly<{ workspaceObservation?: string }> {
  const failure = input.failures.get(goalId);
  if (!failure || !Number.isSafeInteger(failure.count) || failure.count <= 0 || typeof failure.reason !== 'string') return {};
  const match = /^Workspace progress observation failed(?: \(git (rev-parse|status|diff): (exit|signal|timeout|output_limit)\))?$/.exec(failure.reason);
  if (!match) return {};
  return { workspaceObservation: match[1] ? `${match[1]}: ${match[2]}` : 'unknown' };
}

// Journal text is untrusted, so it is redacted again on read; an empty result falls back to the default text.
function escalationSummary(summary: unknown, category: unknown): string | undefined {
  const text = typeof summary === 'string' ? sanitizeSummary(summary) : '';
  if (text === '') return undefined;
  return typeof category === 'string' && isCounted(category as FailureCategory) ? `${text} (${sanitizeSummary(category)})` : text;
}

// Ordered by what unblocks the most work soonest: reviews first, then stuck goals, then housekeeping.
function needsYouItems(input: NeedsYouInput): NeedsYouItem[] {
  const items: NeedsYouItem[] = [];
  for (const approval of [...input.awaiting].sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))) {
    items.push({ kind: 'approval', goalId: approval.goalId, summary: `Review ${approval.goalId} at ${approval.commit.slice(0, 12)}`,
      command: operatorCommands.approve(approval.goalId, approval.attemptId, approval.commit) });
  }
  const byPriority = [...input.goals].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  const lastEscalation = new Map(input.events.filter(event => event.kind === 'goal.escalated' && event.goalId).map(event => [event.goalId,
    escalationSummary(event.summary, event.category)]));
  for (const goal of byPriority.filter(goal => input.states[goal.id] === 'escalated')) {
    items.push({ kind: 'escalated', goalId: goal.id, summary: lastEscalation.get(goal.id) ?? `${goal.id} escalated for a decision`, command: operatorCommands.retry(goal.id), retryResetsFailures: true, ...countedFailures(input, goal.id), ...gitTimeout(input, goal.id), ...workspaceObservation(input, goal.id) });
  }
  for (const proposal of input.humanProposals) {
    items.push({ kind: 'needs-human', goalId: proposal.id, summary: `Planner proposal needs review: ${proposal.title}`, command: operatorCommands.dismiss(proposal.id) });
  }
  for (const goal of byPriority.filter(goal => input.states[goal.id] === 'parked')) {
    const reason = input.failures.get(goal.id)?.reason;
    const preview = reason ? reason.split('\n')[0].slice(0, 160) : '';
    const unsafe = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/.test(preview);
    items.push({ kind: 'parked', goalId: goal.id, summary: `${goal.id} parked${reason && !unsafe ? `: ${preview}` : ''}`, command: operatorCommands.retry(goal.id), retryResetsFailures: true, ...countedFailures(input, goal.id) });
  }
  for (const entry of input.invalid) {
    items.push({ kind: 'invalid-goal', goalId: entry.id, summary: `Fix ${entry.file}: ${entry.error}`, command: operatorCommands.edit(entry.file) });
  }
  if (input.active?.state === 'stale') {
    items.push({ kind: 'stale-attempt', goalId: input.active.goalId, summary: `Engine process ${input.active.pid} for ${input.active.goalId} is not running`, command: operatorCommands.run() });
  }
  if (input.paused !== undefined) {
    const reason = isRecord(input.paused) && typeof input.paused.reason === 'string' ? `: ${input.paused.reason}` : '';
    items.push({ kind: 'paused', summary: `Engine is paused${reason}`, command: operatorCommands.resume() });
  }
  return items.map(item => Object.freeze(item));
}

function plural(count: number, word: string): string {
  return `${count} ${word}`;
}

export function formatOperatorStatus(status: OperatorStatus): string {
  const lines: string[] = [];
  const rate = status.landed.firstTryRate === null ? '' : ` (${status.landed.firstTryRate}% first-try${status.landed.firstTryKnown === undefined ? '' : `, ${status.landed.firstTry} of ${status.landed.firstTryKnown} known`})`;
  const goals = status.goals;
  lines.push(`Landed ${status.landed.count}${rate}. Running ${goals.running}, ready ${goals.ready}, blocked ${goals.blocked}, ` +
    `parked ${goals.parked}, needs you ${status.needsYou.length + status.needsYouOverflow}.`);
  if (goals.total > 0) lines.push(`Current goals · ${goals.landed} of ${goals.total} landed, ${goals.escalated} escalated.`);
  const branch = status.git.branch ?? 'detached';
  lines.push(status.git.tip ? `Target: ${branch} at ${status.git.tip.slice(0, 12)}` : `Target: ${status.git.error ?? 'unknown'}`);
  if (status.git.rollbackTargets) lines.push(`Rollback targets in scanned history: ${status.git.rollbackTargets}`);
  const engine = status.engine.draining ? 'draining'
    : status.engine.paused ? `paused${status.engine.pauseReason ? ` (${status.engine.pauseReason})` : ''}`
      : status.active?.state === 'running' ? 'active'
        : status.providers.some(provider => provider.backingOff) ? 'backoff'
          : status.active?.state === 'stale' ? 'stale' : 'idle';
  lines.push(`Engine: ${engine}`);
  if (status.active) {
    const attempt = status.active;
    const detail = [attempt.phase, attempt.strategy, attempt.provider && attempt.model ? `${attempt.provider}/${attempt.model}` : attempt.provider].filter(Boolean).join(', ');
    lines.push(`Attempt: ${attempt.goalId} #${attempt.attemptNumber} ${attempt.state}${detail ? ` (${detail})` : ''}, updated ${attempt.updatedAt}`);
  }
  const healthUnusable = status.warnings.includes('Invalid provider-health.json');
  const troubled = status.providers.filter(provider => provider.status !== 'ok' || provider.backingOff);
  for (const provider of troubled) {
    lines.push(`Provider: ${provider.name} ${provider.status}${provider.backingOff && provider.backoffUntil ? ` until ${provider.backoffUntil}` : ''}` +
      `${provider.lastCategory ? ` (${provider.lastCategory})` : ''}` +
      `${provider.backingOff ? '' : healthUnusable ? ' - provider health unreadable, recovery state unknown'
        : ' - no active backoff, recovery possible now'}`);
  }
  if (status.providerBlockingUnknown) {
    lines.push('Provider recovery: unknown - provider health is unreadable and no usable backoff is recorded, so it is unclear whether a provider failure still blocks work.');
  }
  if (status.lastProviderFailure) {
    const failure = status.lastProviderFailure;
    lines.push(`Last provider failure: ${failure.goalId} ${failure.category} during ${failure.phase}`);
  }
  if (status.resourceAdmissionBlock) {
    const { goalId, reason } = status.resourceAdmissionBlock;
    const cause = reason ? `${reason} admission` : 'machine/quota admission';
    lines.push(`Resource admission: ${goalId} blocked by ${cause} (budget-exhausted, uncounted) - wait for capacity, no failure recorded`);
  }
  if (status.readyFailures) {
    const entries = Object.entries(status.readyFailures).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (entries.length) lines.push(`Ready with counted failures: ${entries.map(([id, count]) => `${id}=${count}`).join(', ')}`);
  }
  if (status.needsYou.length) {
    lines.push('', 'Needs you:');
    for (const item of status.needsYou) {
      if (item.gitTimeout) lines.push(`  Failure ledger for ${item.goalId} reports a Git timeout.`);
      if (item.workspaceObservation !== undefined && item.countedFailures !== undefined) {
        lines.push(`  Workspace observation failed for ${item.goalId}${item.workspaceObservation === 'unknown' ? '' : ` (git ${item.workspaceObservation})`}.`);
      }
      if (item.countedFailures !== undefined) lines.push(`  Counted failures for ${item.goalId}: ${item.countedFailures}`);
      lines.push(`  - ${item.summary}`);
      if (item.retryResetsFailures) lines.push("    Retry requests a reset of this goal's failure count.");
      lines.push(`    ${item.command}`);
    }
    if (status.needsYouOverflow) lines.push(`  ...and ${plural(status.needsYouOverflow, 'more')}. Use --json to list them all.`);
  }
  if (status.warnings.length) {
    lines.push('', 'Warnings:');
    for (const warning of status.warnings) lines.push(`  - ${warning}`);
  }
  return `${lines.join('\n')}\n`;
}

// Callers that need every Needs You item can raise needsYouLimit when building the status.
export function formatOperatorStatusJson(status: OperatorStatus): string {
  return `${JSON.stringify(status, null, 2)}\n`;
}

export type FollowEventsOptions = Readonly<{
  kind?: string | readonly string[];
  goalId?: string;
  signal?: AbortSignal;
  intervalMs?: number;
  fromStart?: boolean;
  onEvent: (event: EventRecord) => void;
}>;

// Polls events.jsonl for appended lines. A shorter file means it was rotated or truncated, so reading restarts from the
// top. Resolves when the signal aborts.
export async function followEvents(stateDir: string, options: FollowEventsOptions): Promise<void> {
  const path = join(stateDir, stateFiles.events);
  const kinds = options.kind === undefined ? undefined : new Set(typeof options.kind === 'string' ? [options.kind] : options.kind);
  const interval = Math.max(10, options.intervalMs ?? 500);
  let offset = options.fromStart ? 0 : (lstatSync(path, { throwIfNoEntry: false })?.size ?? 0);
  const poll = (): void => {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile()) return;
    if (info.size < offset) offset = 0;
    if (info.size === offset) return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const size = Math.min(fstatSync(fd).size - offset, 4 * 1024 * 1024);
      if (size <= 0) return;
      const buffer = Buffer.alloc(size);
      const read = readSync(fd, buffer, 0, size, offset);
      // Only complete lines are consumed; a line still being written is read again on the next poll.
      const end = buffer.subarray(0, read).lastIndexOf(0x0a);
      if (end === -1) return;
      offset += end + 1;
      for (const event of parseEventLines(buffer.subarray(0, end).toString('utf8'))) {
        if ((!kinds || kinds.has(event.kind)) && (!options.goalId || options.goalId === event.goalId)) options.onEvent(event);
      }
    } finally {
      closeSync(fd);
    }
  };
  while (!options.signal?.aborted) {
    poll();
    try { await sleep(interval, undefined, { signal: options.signal }); }
    catch (error) { if (!options.signal?.aborted) throw error; }
  }
}
