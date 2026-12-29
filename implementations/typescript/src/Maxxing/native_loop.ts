import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CommandStalledError } from './native_command.ts';
import { goalHash, parseJson, parseQueue, targetGoalHash, type Goal as GoalContract } from './native_contracts.ts';
import { sanitizeSummary, type EngineEvents, type ProposalProvenance } from './native_events.ts';
import { boundDiagnostic, BudgetExhausted, classifyFailure, DeferredRepair, EngineFailure, failureMessage, isCounted, type openFailureHistory, type PlanningEvidence } from './native_failures.ts';
import { executable, pinGit } from './native_git.ts';
import { readGoalSource, steeringRoot, type GoalSource } from './native_goal_source.ts';
import { NativeInferenceError, runInference } from './native_inference.ts';
import { openOperatorGate, QueueChanged, type OperatorGate } from './native_operator_gate.ts';
import { derivePreventionTasks, type PreventionTask } from './native_improvements.ts';
import { readEvents } from './native_operator_state.ts';
import { readMainLanded } from './native_loop_git.ts';
import { type AttentionHint, boundedProposal, editableBudgetReason, plannerPromptData, planPrompt, planTargetProposals, proposalsForHumanReview, targetProposal, type ProposedGoal, type TargetPlannerScope } from './native_planner.ts';
import { passAllowed, recordPass, settlePass, type PassRecord, type PassView } from './native_planner_pass.ts';
import { sourceProfiles } from './native_profile.ts';
import { checkSelfHealthTree, runQueue } from './native_queue.ts';
import { recoverBrokenLanding, RollbackApplied } from './native_rollback.ts';
import { nextAction, reconcile } from './native_scheduler.ts';
import type { Action, Snapshot } from './native_scheduler.ts';
import { withQueueState } from './native_state.ts';
import { buildPlannerSteeringBlock, loadSteering, resolveLandingMode, UnsafeSteeringPath, type Steering } from './native_steering.ts';
import { checkTargetStoragePaths } from './native_target_manifest.ts';

export { readLandedTrailers } from './native_loop_git.ts';

type Goal = { id: string; dependsOn: readonly string[] };
type Fields = Record<string, unknown>;
type Result = { line: string; status: 0 | 1; again?: boolean; wakeAt?: number };
type PlannerFile = 'planner.json' | 'proposals.json' | 'admitted.json';
type StateFile = PlannerFile | 'failures.json';
export type FailureState = Readonly<Record<string, Readonly<{ count: number; reason: string }>>>;
type StateIO = {
  readFailures(): string | null;
  readState(file: PlannerFile): unknown;
  writeState(file: StateFile, value: PassRecord | readonly unknown[] | FailureState): void;
  readPreventionTasks?(): readonly PreventionTask[];
  readAttention?(): readonly AttentionHint[];
};
type PlannerTree = { paths: readonly string[]; sizes: ReadonlyMap<string, number> };
type PlannerTreeResult = PlannerTree | readonly string[];
export type PlannerIO = StateIO & {
  continuous?: boolean;
  // Standalone watches bound plans without a landing, even if a proposal
  // was admitted. Supervised campaigns retain their own escalation ceiling.
  watch?: boolean;
  objective: string;
  ambitionId?: string;
  reviewer: Parameters<typeof runInference>[0];
  manifestGoals: readonly GoalContract[];
  regressionChecks?: GoalContract['checks'];
  target?: { scope: TargetPlannerScope; checks: readonly (readonly string[])[]; workspace?: boolean; sourceBudget?: number; hillIds?: readonly string[] };
  watching?: boolean;
  evidence?(id: string, admitted?: Fields): PlanningEvidence | undefined;
  planInWorkspace?(tip: string, prompt: string): Promise<string>;
  steering?: Steering;
  readTip(): string | Promise<string>;
  readTree(request: ReturnType<typeof plannerTreeRequest>): PlannerTreeResult | Promise<PlannerTreeResult>;
  readObjective(): string | undefined;
  infer: typeof runInference;
  now(): number;
};
type LoopIO = {
  readLanded(landingTip: string | undefined, goalIds: ReadonlySet<string>, admitted: ReadonlyMap<string, Fields>): ReadonlySet<string> | Promise<ReadonlySet<string>>;
  runGoal(id: string, admitted?: Fields, guidance?: string, finalAttempt?: boolean, once?: boolean, onCounted?: (error: unknown) => void): void | Promise<void>;
  reportFailure(id: string, error: unknown): void;
  // Scheduling hint only. The queue still enforces the actual approval gate.
  approvalLast?: (id: string, admitted?: Fields) => boolean;
  // Only a standalone watcher owns the next wake. Other callers yield.
  retryAt?(category: ReturnType<typeof classifyFailure>): number | undefined;
};

export function approvalOrder(goals: readonly Pick<GoalContract, 'id' | 'editableFiles' | 'approval'>[],
  steering?: Steering, selfTarget = false): NonNullable<LoopIO['approvalLast']> {
  const supplied = new Map(goals.map(goal => [goal.id, goal]));
  return (id, admitted) => {
    const goal = supplied.get(id) ?? admitted;
    if (goal?.approval === 'human') return true;
    if (!steering || !Array.isArray(goal?.editableFiles)) return false;
    return resolveLandingMode({ paths: goal.editableFiles, config: steering.config, protectedPaths: steering.protectedPaths,
      selfTarget }).mode === 'human';
  };
}

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const reasonByteLimit = 1000;
const failureReason = failureMessage;

export function parseFailures(raw: string | null): FailureState {
  if (raw === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error('Invalid failures.json', { cause: error });
  }
  if (!isRecord(value)) throw new Error('Invalid failures.json');
  return Object.fromEntries(Object.entries(value).map(([id, entry]) => {
    if (!isRecord(entry)) throw new Error('Invalid failures.json');
    const { count, reason } = entry;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 ||
        typeof reason !== 'string' || Buffer.byteLength(reason, 'utf8') > reasonByteLimit) {
      throw new Error('Invalid failures.json');
    }
    return [id, { count, reason }] as const;
  }));
}

export function recordFailure(state: FailureState, id: string, reason: string, alreadyFailedThisRun: boolean): FailureState {
  const previous = Object.hasOwn(state, id) ? state[id] : undefined;
  const count = previous ? previous.count + (alreadyFailedThisRun ? 0 : 1) : 1;
  if (!Number.isSafeInteger(count)) throw new Error(`Failure count exceeds safe integer range for ${id}`);
  return { ...state, [id]: { count, reason: boundDiagnostic(reason, reasonByteLimit) } };
}

export function parkedFriction(state: FailureState, maxAttempts: (id: string) => number = () => 2): ReadonlyArray<Readonly<{ id: string; reason: string }>> {
  return Object.entries(state).filter(([id, { count }]) => count >= maxAttempts(id)).map(([id, { reason }]) => ({ id, reason }));
}

function readRegressionChecks(value: unknown): GoalContract['checks'] {
  const invalid = (): never => { throw new Error('Invalid loop manifest regressionChecks'); };
  if (!Array.isArray(value)) return invalid();
  const checks = Array.from(value, (entry: unknown) => {
    if (!isRecord(entry) || Reflect.ownKeys(entry).length !== 2 ||
        !Object.hasOwn(entry, 'args') || !Object.hasOwn(entry, 'expectedOutput') ||
        !Array.isArray(entry.args) || typeof entry.expectedOutput !== 'string') return invalid();
    const args = Array.from(entry.args, (arg: unknown) => typeof arg === 'string' ? arg : invalid());
    return { args, expectedOutput: entry.expectedOutput };
  });
  // Use the queue parser as the authority for goal-check limits.
  return parseQueue(Buffer.from(JSON.stringify({
    openAiCallsPerDay: 2,
    openAiBuilder: { provider: 'openai', model: 'gpt-5.3-codex', effort: 'medium' },
    copilotBuilder: { provider: 'copilot', model: 'gpt-5.2-codex', effort: 'medium' },
    copilotReviewer: { provider: 'copilot', model: 'gpt-5.3-codex', effort: 'medium' },
    goals: [{
      id: 'loop-regression-checks', ambitionId: 'guide-refresh', title: 'Regression checks',
      body: 'Validate regression checks', language: 'typescript',
      editableFiles: [sourceProfiles.typescript.root + 'native_loop.ts'], contextFiles: [], checks,
    }],
  }))).goals[0].checks;
}

// Only the first `checked` goals must depend on listed goals; later admitted goals may depend on landed-only IDs.
export function splitLoopManifest(input: unknown, checked = Infinity) {
  if (!isRecord(input) || !Array.isArray(input.goals)) {
    throw new Error('Loop manifest requires a goals array');
  }
  const { objective: value, regressionChecks: rawChecks, ...queue } = input;
  const regressionChecks = Object.hasOwn(input, 'regressionChecks') ? readRegressionChecks(rawChecks) : undefined;
  let objective: string | undefined;
  if (Object.hasOwn(input, 'objective')) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error('Loop manifest objective must be a nonblank string');
    }
    objective = value;
  }
  const goals: Goal[] = [];
  const queueGoals = input.goals.map((value: unknown) => {
    if (!isRecord(value) || typeof value.id !== 'string') {
      throw new Error('Loop manifest goal requires a string ID');
    }
    const { id } = value;
    const { dependsOn, ...goal } = value;
    const dependencies: string[] = [];
    if (Object.hasOwn(value, 'dependsOn')) {
      if (!Array.isArray(dependsOn)) throw new Error(`Invalid dependsOn for ${id}`);
      for (const dependency of dependsOn) {
        if (typeof dependency !== 'string') throw new Error(`Invalid dependsOn for ${id}`);
        dependencies.push(dependency);
      }
    }
    goals.push({ id, dependsOn: dependencies });
    return goal;
  });
  const ids = new Set(goals.map(goal => goal.id));
  for (const goal of goals.slice(0, checked)) {
    for (const dependency of goal.dependsOn) {
      if (!ids.has(dependency)) throw new Error(`Unknown dependency ${dependency} for ${goal.id}`);
    }
  }
  return {
    goals, objective, queue: { ...queue, goals: queueGoals },
    ...(regressionChecks === undefined ? {} : { regressionChecks }),
  };
}

export function singleGoalManifest(queue: { goals: readonly Fields[] }, id: string): string {
  const goal = queue.goals.find(goal => goal.id === id);
  if (!goal) throw new Error(`Unknown loop goal ${id}`);
  return JSON.stringify({ ...queue, goals: [goal] });
}

export function loopSnapshot(
  goals: readonly Goal[], landed: ReadonlySet<string>, parked: ReadonlySet<string>, objective?: string,
): Snapshot {
  const ids = new Set(goals.map(goal => goal.id));
  const tasks = reconcile(goals.map(goal => {
    // A dependency that landed without being scheduled is already satisfied.
    const dependsOn = goal.dependsOn.filter(id => ids.has(id) || !landed.has(id));
    return {
      ...goal,
      dependsOn,
      state: dependsOn.length ? 'waiting' : 'ready',
      rounds: 0,
      maxRounds: 1,
    };
  }), landed);
  for (const task of tasks) {
    if (task.state !== 'landed' && parked.has(task.id)) task.state = 'parked';
  }
  return { tasks, slots: 1, running: 0, tipHealthy: true, paused: false, plannerAllowed: objective !== undefined };
}

export function finishLoop(action: Exclude<Action, { kind: 'dispatch' }>, snapshot: Snapshot): Result {
  return {
    line: action.kind === 'wait' ? `wait ${action.reason} ${action.wakeOn}` : action.kind,
    status: snapshot.tasks.every(task => task.state === 'landed') ? 0 : 1,
  };
}

function readPassRecord(value: unknown): PassRecord | null {
  if (value === undefined) return null;
  if (isRecord(value)) {
    const { ambitionHash, landingTip, finishedAt, emptyPasses } = value;
    if (typeof ambitionHash === 'string' && typeof landingTip === 'string' &&
        typeof finishedAt === 'number' && Number.isFinite(finishedAt) &&
        typeof emptyPasses === 'number' && Number.isInteger(emptyPasses) && emptyPasses >= 0) {
      return { ambitionHash, landingTip, finishedAt, emptyPasses };
    }
  }
  // A corrupt pass record only holds cooldown bookkeeping; plan from a cold state.
  return null;
}

function readList(value: unknown, file: PlannerFile): readonly unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`Invalid ${file}`);
  return value;
}

export function decodeSavedProposals(raw: string | undefined): readonly unknown[] {
  return readList(raw === undefined ? undefined : parseJson(raw), 'proposals.json').map(entry =>
    isRecord(entry) && !Object.hasOwn(entry, 'contextFiles') ? { ...entry, contextFiles: [] } : entry);
}

export function hasInvalidExpectedOutput(checks: GoalContract['checks']): boolean {
  return checks.some(({ expectedOutput }) => expectedOutput === '' || Buffer.byteLength(expectedOutput, 'utf8') > 200);
}

export function mergeRegressionChecks(
  checks: GoalContract['checks'], regressionChecks: GoalContract['checks'],
): GoalContract['checks'] {
  const merged = [...checks];
  for (const check of regressionChecks) {
    if (!merged.some(({ args, expectedOutput }) => expectedOutput === check.expectedOutput &&
        args.length === check.args.length && args.every((arg, i) => arg === check.args[i]))) merged.push(check);
  }
  return merged;
}

// Target gates always execute the pinned settings, never these contract descriptions.
// Inline programs can exceed the 1 KiB contract argument limit or crowd out planner context.
export function describeTargetChecks(checks: readonly (readonly string[])[]) {
  return checks.map(args => {
    const command = JSON.stringify(args);
    return Buffer.byteLength(command) <= 1024 ? args :
      ['operator-check', 'sha256:' + createHash('sha256').update(command).digest('hex')];
  });
}

function decideProposalAdmission(
  proposal: ProposedGoal, { paths, sizes }: PlannerTree, ambitionId: string, regressionChecks: GoalContract['checks'],
  target?: PlannerIO['target'],
): { contract: Omit<GoalContract, 'language'> & { language?: 'typescript' }; budgetReason: null } |
   { contract: null; budgetReason: string } {
  const { id, title, acceptance, nonGoals, whyNow, editableFiles, contextFiles = [], checks } = proposal;
  const combinedPaths = [...editableFiles, ...contextFiles];
  for (const path of combinedPaths) {
    if (!sizes.has(path) && paths.includes(path)) throw new Error(`Missing landing-tip byte count for ${path}`);
  }
  const budgetReason = target?.workspace ? null : editableBudgetReason(combinedPaths, sizes, target?.sourceBudget);
  if (budgetReason !== null) return { contract: null, budgetReason };
  const body = `Acceptance: ${acceptance}\n\nNon-goals:\n${nonGoals.map(item => `- ${item}`).join('\n')}\n\nWhy now: ${whyNow}`;
  return {
    contract: {
      id, ambitionId, title, body, editableFiles, contextFiles,
      ...(target ? { checks: describeTargetChecks(target.checks).map(args => ({ args, expectedOutput: '' })) } :
        { language: 'typescript', checks: mergeRegressionChecks(checks, regressionChecks) }),
    },
    budgetReason: null,
  };
}

export function hashObjective(objective: string, steering?: Steering, sourceBudget = 40000): string {
  // Preserve existing pass records unless the effective source allowance changed.
  const hash = createHash('sha256');
  if (sourceBudget !== 40000) hash.update('target-source-bytes=' + sourceBudget + '\0');
  if (steering?.ambition || steering?.hills || steering?.constraints) hash.update(steering.steeringHash).update('\0');
  return hash.update(objective).digest('hex');
}

const plannerCooldownMs = 10 * 60 * 1000;
const maxDismissedGoalIds = 20;
// Oldest-first list of every currently dismissed ID, kept across loop ticks in this process.
// Only the prompt output is capped, so IDs outside the window are not mistaken for new arrivals.
let trackedDismissed: string[] = [];

export function resetDismissedWindow(): void {
  trackedDismissed = [];
}

function observeDismissed(current: ReadonlySet<string>): readonly string[] {
  const seen = new Set(trackedDismissed);
  trackedDismissed = [...trackedDismissed.filter(id => current.has(id)),
    ...[...current].filter(id => !seen.has(id))];
  return trackedDismissed.slice(-maxDismissedGoalIds);
}

const watchSignals = new WeakSet<AbortSignal>();

// Only signals created by watchRepository qualify; a signal passed by a finite caller never does.
export function isActiveWatch(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && watchSignals.has(signal) && !signal.aborted;
}

type WatchPass = { status: number; again?: boolean; wakeAt?: number };

function fileRevision(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  return stat && `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
}

function watchedEntries(root: string) {
  try {
    return lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(root) : [];
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

// Only inspect metadata while idle. Re-read validated content under the normal
// pass boundary, including custom steering paths after a config edit.
export function watchInputs(repository: string, manifest: string, settings?: string) {
  let configRevision: string | undefined;
  let docs: string[] = [];
  return {
    inputs() {
      const root = steeringRoot(manifest);
      const config = root && JSON.stringify([root, fileRevision(join(root, '.maxxing/config.json')), fileRevision(join(root, 'maxxing.json')),
        fileRevision(join(root, '.maxxing'))]);
      if (config !== configRevision) {
        docs = [];
        configRevision = config;
        if (root) {
          try {
            const { ambition, hills, constraints } = loadSteering(root).config;
            docs = [ambition, hills, constraints].map(path => join(root, path));
          } catch (error) {
            // The pass reports malformed steering. Keep watching for a corrected config.
            if (error instanceof UnsafeSteeringPath) throw error;
            configRevision = undefined;
          }
        }
      }
      const goals = watchedEntries(manifest).filter(name => /\.md$/i.test(name)).sort().slice(0, 512)
        .map(name => [name, fileRevision(join(manifest, name))]);
      return JSON.stringify([configRevision, ...docs.map(fileRevision), settings && fileRevision(settings), fileRevision(manifest), goals]);
    },
    tip: () => JSON.stringify(['refs/heads/main', 'packed-refs'].map(ref => fileRevision(join(repository, ref)))),
  };
}

export function watchRetry(connectivity: { nextRetry(): number | undefined }): NonNullable<LoopIO['retryAt']> {
  return category => {
    if (['provider-outage', 'network', 'rate-limit'].includes(category)) return connectivity.nextRetry();
    if (['check-failed', 'review-invalid', 'review-rejected', 'no-change', 'timeout', 'hung', 'livelock', 'patch-failed'].includes(category)) {
      return Date.now() + 15_000;
    }
  };
}

function requests(state: string) {
  const entries = new Map<string, string | undefined>();
  for (const dir of ['retry-requests', 'approvals']) {
    const root = join(state, dir);
    for (const name of watchedEntries(root)) {
      if (!name.startsWith('.') && name.endsWith('.json')) entries.set(dir + '/' + name, fileRevision(join(root, name)));
    }
  }
  return entries;
}

export async function watchRepository(
  run: (signal: AbortSignal, refresh: () => boolean) => Promise<number | WatchPass>, state: string,
  target?: { inputs(): string; tip(): string },
): Promise<number> {
  const stop = new AbortController();
  watchSignals.add(stop.signal);
  const finish = () => stop.abort();
  process.once('SIGINT', finish);
  process.once('SIGTERM', finish);
  const controls = ['paused.json', 'drain.json', 'dismissed'];
  const revision = () => JSON.stringify([...controls.map(file => fileRevision(join(state, file))), target?.inputs()]);
  try {
    let pass: WatchPass = { status: 0 };
    while (!stop.signal.aborted) {
      // Changes during a pass must survive the transition to idle. Consuming
      // a retry or approval ourselves is not a reason to try again.
      const before = revision();
      const beforeTip = target?.tip();
      const pending = requests(state);
      try {
        const refresh = () => before !== revision() || [...requests(state)].some(([path, value]) =>
          path.startsWith('retry-requests/') && pending.get(path) !== value);
        const result = await run(stop.signal, refresh);
        pass = typeof result === 'number' ? { status: result } : result;
      } catch (error) {
        if (isCounted(classifyFailure(error)) && !(error instanceof PlannerPassError)) throw error;
        console.error(failureReason(error));
        pass = { status: 1 };
      }
      if (stop.signal.aborted || fileRevision(join(state, 'drain.json'))) break;
      if (pass.again) continue;
      // A ref can advance during the final scan. Reconcile once even if the
      // change was ours. An unchanged follow-up pass then waits normally.
      if (beforeTip !== target?.tip()) continue;
      const deadline = pass.wakeAt ?? Date.now() + plannerCooldownMs;
      while (!stop.signal.aborted && Date.now() < deadline && before === revision() && beforeTip === target?.tip()) {
        if ([...requests(state)].some(([path, value]) => pending.get(path) !== value)) break;
        try {
          await sleep(Math.min(500, deadline - Date.now()), undefined, { signal: stop.signal });
        } catch (error) {
          if (!stop.signal.aborted) throw error;
        }
      }
    }
    return pass.status;
  } finally {
    process.off('SIGINT', finish);
    process.off('SIGTERM', finish);
  }
}

class PlannerPassError extends Error {}

export function plannerTreeRequest(landingTip: string): Readonly<{ tree: string; prefix: string }> {
  return { tree: landingTip, prefix: sourceProfiles.typescript.root };
}

function usableEvents<T>(events: T | undefined): T | undefined {
  const sink = events as { emit?: unknown; begin?: unknown } | null | undefined;
  return typeof sink?.emit === 'function' && typeof sink.begin === 'function' ? events : undefined;
}

function skippedPlan(
  reason: 'cooldown' | 'empty-pass-limit' | 'escalations-pending' | 'retry-pending' | 'budget-exhausted', events?: EngineEvents,
  failed?: { goalId: string; category: string },
) {
  const line = `plan skipped: ${reason}`;
  usableEvents(events)?.emit({
    kind: 'plan.skipped', category: reason, outcome: 'skipped',
    summary: failed ? `${line} (${failed.category})` : line, ...(failed && { goalId: failed.goalId }),
  });
  return { line };
}

async function runPlan(
  planner: PlannerIO, before: PassView, last: PassRecord | null, known: ReadonlySet<string>,
  landed: ReadonlySet<string>, friction: ReturnType<typeof parkedFriction>, pending: readonly unknown[],
  readTree: () => Promise<PlannerTree>, admitted: ReadonlyMap<string, Fields>, events?: EngineEvents,
  dismissed: ReadonlySet<string> = new Set(), recentDismissals: readonly string[] = [],
): Promise<{ line: string; rejected?: true; wakeAt?: number; batch?: { proposals: readonly unknown[]; record: PassRecord } }> {
  if (!planner.watch && friction.length >= 3 && !(planner.target && (planner.continuous === true || planner.watching === true))) return skippedPlan('escalations-pending', events);
  // A continuous owner revalidates each advance before another bounded batch.
  const advanced = planner.continuous && last !== null &&
    last.ambitionHash === before.ambitionHash && last.landingTip !== before.landingTip;
  const decision = passAllowed(advanced ? null : last, before, planner.now(), { cooldownMs: plannerCooldownMs, emptyPassLimit: 3 });
  if (!decision.allowed) return {
    ...skippedPlan(decision.reason, events), ...('wakeAt' in decision ? { wakeAt: decision.wakeAt } : {}),
  };
  const { paths, sizes } = await readTree();
  const { target } = planner;
  const scopedPaths = target ? paths.filter(target.scope).sort() : paths;
  const data = target ? { sourcePaths: scopedPaths } : plannerPromptData(paths, planner.manifestGoals);
  const regressionChecks = planner.regressionChecks ?? [];
  const evidence = planner.evidence;
  let preventionTasks: PreventionTask[] = [];
  try {
    preventionTasks = (planner.readPreventionTasks?.() ?? []).slice(0, 3).map(({ id, failureClass, question, comparison, disproof }) =>
      ({ id, failureClass, question, comparison, disproof }));
  } catch {
    preventionTasks = [];
  }
  let attention: AttentionHint[] = [];
  try {
    const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? { value: Math.min(value, 1_000_000) } : undefined;
    const text = (value: unknown, max: number) => typeof value === 'string' && sanitizeSummary(value) ? sanitizeSummary(value).slice(0, max) : undefined;
    const candidates = (planner.readAttention?.() ?? []).slice(0, 100).flatMap(item => {
      if (!isRecord(item) || typeof item.id !== 'string' || typeof item.reason !== 'string') return [];
      // Keep up to three trailing segments so duplicate basenames stay distinguishable; drop traversal and drive-like segments.
      const suffix = typeof item.file === 'string' ? item.file.split(/[\\/]/).filter(part => part && part !== '.' && part !== '..' && !/^[A-Za-z]:$/.test(part)).slice(-3).join('/') : '';
      const safeFile = text(suffix, 4096);
      const file = safeFile && safeFile.length > 128 ? safeFile.slice(-128).replace(/^[^/]*\//, '') || safeFile.slice(-128) : safeFile;
      const changes = count(item.changes);
      const emptyMentions = count(item.emptyMentions);
      const planningHint = text(item.planningHint, 160);
      const researchHint = text(item.researchHint, 160);
      return [{
        id: sanitizeSummary(item.id).slice(0, 128), reason: sanitizeSummary(item.reason),
        ...(file && { file }),
        ...(changes && { changes: changes.value }),
        ...(emptyMentions && { emptyMentions: emptyMentions.value }),
        ...(planningHint && { planningHint }),
        ...(researchHint && { researchHint }),
      }];
    });
    // Neglected workflows (many empty mentions, little churn) first; ties keep source order.
    const neglect = (hint: AttentionHint) => (hint.emptyMentions ?? 0) / (1 + (hint.changes ?? 0));
    attention = candidates.map((hint, index) => ({ hint, index }))
      .sort((a, b) => neglect(b.hint) - neglect(a.hint) || a.index - b.index)
      .slice(0, 5).map(({ hint }) => hint);
  } catch {
    attention = [];
  }
  if (target) {
    // Admission order is the loaded map's insertion order; only current hill IDs are ever emitted.
    const window = [...admitted.values()].slice(-25).map(entry => entry.ambitionId);
    const active = new Set(target.hillIds ?? []);
    const matching = window.filter(id => typeof id === 'string' && active.has(id));
    if (window.length) {
      const seenHills = new Set(matching);
      const gaps = [...active].filter(id => !seenHills.has(id)).slice(0, 5).map(id => ({
        id,
        reason: `No admissions for this active hill among the last 25 admissions (${matching.length} matched current hills).`,
        planningHint: 'Search hint only: absence is not proof of unmet need, progress, a quota or authority to act.',
        researchHint: 'Name one concrete unmet outcome here and compare it with a control hill that has recent admissions.',
      }));
      // The prompt keeps five hints, so reserve room for gaps rather than letting file hints crowd them out.
      const reserved = Math.min(gaps.length, 2);
      attention = [...attention.slice(0, 5 - reserved), ...gaps].slice(0, 5);
    }
  }
  if (evidence) {
    friction = friction.map(({ id, reason }) => ({
      id, reason: sanitizeSummary(reason), evidence: evidence(id, admitted.get(id)),
    }));
  }
  const raw = await planner.infer(planner.reviewer, planPrompt({
    objective: planner.objective, existingIds: [...known], recentLandings: [...landed], friction,
    steering: planner.steering && buildPlannerSteeringBlock(planner.steering, { recentLandings: [...landed], friction }).text,
    ...data,
    ...(preventionTasks.length ? { preventionTasks } : {}),
    ...(target ? { targetChecks: describeTargetChecks(target.checks), workspace: target.workspace, sourceBudget: target.sourceBudget, hillIds: target.hillIds,
      held: pending.slice(-6).flatMap(item => isRecord(item) && typeof item.id === 'string'
        ? [{ id: sanitizeSummary(item.id), reason: typeof item.detail === 'string' ? sanitizeSummary(item.detail) : 'needs-human' }] : []),
      dismissedGoalIds: recentDismissals.map(sanitizeSummary),
      ...(attention.length ? { attention } : {}),
    } : regressionChecks.length
      ? { exampleChecks: [...plannerPromptData(paths, planner.manifestGoals).exampleChecks, ...regressionChecks] } : {}),
  }, sizes));
  const after = {
    landingTip: await planner.readTip(),
    ambitionHash: hashObjective(planner.readObjective() ?? '', planner.steering, planner.target?.sourceBudget),
  };
  let outcome = settlePass(before, after, raw, known, target
    ? (reply, ids) => planTargetProposals(reply, ids, scopedPaths, target.scope, target.hillIds, landed, dismissed) : undefined);
  if (!target && outcome.kind === 'invalid') {
    const reviewable = proposalsForHumanReview(raw, known) ?? proposalsForHumanReview(raw, known, paths);
    if (reviewable && reviewable.goals.length !== 0) outcome = { kind: 'proposed', goals: reviewable.goals };
  }
  const record = recordPass(last, before, outcome, planner.now());
  if (outcome.kind === 'proposed') {
    const proposals = [...pending, ...outcome.goals];
    // Retain proposals before recording a completed pass that can trigger cooldown.
    planner.writeState('proposals.json', proposals);
    planner.writeState('planner.json', record);
    return { line: `planned ${outcome.goals.length} proposals`, batch: { proposals, record } };
  }
  planner.writeState('planner.json', record);
  if (outcome.kind === 'empty') return { line: `planned none: ${outcome.reason}` };
  if (outcome.kind === 'invalid' && target && planner.continuous === true && record.emptyPasses < 3) {
    return { line: 'plan rejected: invalid-reply', rejected: true };
  }
  throw new Error(outcome.kind === 'stale' ? 'Planner pass became stale' : 'Invalid planner reply');
}

// Called under the queue lease. A pre-existing attempt is not a new queue entry on upgrade.
export function observeMarkdownQueue(stateDir: string, source: GoalSource, events: EngineEvents): void {
  if (!source.markdown.size) return;
  const seen = new Set(readEvents(stateDir, { kind: ['goal.queued', 'attempt.started', 'goal.landed'] })
    .map(event => `${event.goalId}\0${event.contractHash}`));
  for (const { id, contractHash } of source.markdown.values()) {
    if (seen.has(`${id}\0${contractHash}`)) continue;
    events.emit({ kind: 'goal.queued', goalId: id, contractHash, category: 'markdown', summary: 'Markdown goal first observed' });
  }
}

export async function runLoop(
  goals: readonly Goal[], io: LoopIO, planner?: PlannerIO, state: StateIO | undefined = planner,
  resilience?: { events: EngineEvents; history: ReturnType<typeof openFailureHistory> },
  operator?: OperatorGate, maxAttempts: (id: string) => number = () => 2,
): Promise<Result> {
  let failures = parseFailures(state?.readFailures() ?? null);
  const failedThisRun = new Set<string>();
  const retryTimes = new Map<string, number>();
  const waitingForBudget = new Set<string>();
  const failedCategory = new Map<string, string>();
  function failGoal(id: string, error: unknown) {
    const candidate = error instanceof DeferredRepair ? error.candidate : error;
    const category = classifyFailure(candidate);
    failedCategory.set(id, category);
    if (isCounted(category)) {
      failures = recordFailure(failures, id, failureReason(candidate), failedThisRun.has(id));
      const limit = maxAttempts(id);
      if ((category === 'oscillation' || category === 'operator-rejected') && failures[id].count < limit) {
        failures = { ...failures, [id]: { ...failures[id], count: limit } };
      }
      state?.writeState('failures.json', failures);
    }
    // Refresh the incident when a single authorized retry fails, even if the
    // transport failed before a new attempt could be charged.
    if (Object.hasOwn(failures, id) && failures[id].count >= maxAttempts(id)) {
      resilience?.history.escalate(id, undefined, category);
    }
    const cause = error instanceof DeferredRepair ? error.cause : error;
    const at = cause instanceof BudgetExhausted ? cause.retryAt : io.retryAt?.(classifyFailure(error));
    if (at !== undefined) retryTimes.set(id, at);
    else retryTimes.delete(id);
    waitingForBudget.delete(id);
    if (classifyFailure(error) === 'budget-exhausted') {
      waitingForBudget.add(id);
      usableEvents(resilience?.events)?.emit({ kind: 'goal.deferred', goalId: id, category: 'budget-exhausted', retryAt: at,
        summary: 'Waiting for the rolling build allowance' });
    }
    failedThisRun.add(id);
    io.reportFailure(id, error);
  }
  const stored = [...readList(state?.readState('admitted.json'), 'admitted.json')];
  const restored = splitLoopManifest({ goals: [...goals, ...stored] }, goals.length);
  const scheduled = restored.goals;
  const known = new Set(scheduled.map(goal => goal.id));
  if (known.size !== scheduled.length) throw new Error('Duplicate loop goal ID');
  const admitted = new Map<string, Fields>();
  for (let i = goals.length; i < scheduled.length; i++) {
    admitted.set(scheduled[i].id, restored.queue.goals[i]);
  }
  const recorded = new Set<string>();
  // Persistence failures propagate so provenance is never silently dropped.
  function recordDecisions(decisions: readonly ProposalProvenance[], kind: 'proposal.held' | 'proposal.admitted') {
    for (const item of decisions) {
      const key = `${item.disposition}:${item.proposalId}:${item.identity}`;
      if (recorded.has(key)) continue;
      usableEvents(resilience?.events)?.emit({
        kind, goalId: item.proposalId, ...(item.disposition === 'admitted' && { contractHash: item.identity }),
        outcome: item.disposition, summary: `Proposal ${item.disposition}`, provenance: item,
      });
      recorded.add(key);
    }
  }
  async function admitProposals(
    planner: PlannerIO, proposals: readonly unknown[], record: PassRecord | null, readTree: () => Promise<PlannerTree>,
    landed: ReadonlySet<string>, parked: ReadonlySet<string>, passId?: string, dismissed?: ReadonlySet<string>,
  ) {
    const pending: Fields[] = [];
    const held: ProposalProvenance[] = [];
    const taken: ProposalProvenance[] = [];
    const reserved = new Set(proposals.flatMap(entry =>
      isRecord(entry) && entry.reason === 'needs-human' && typeof entry.id === 'string' ? [entry.id] : []));
    const available = new Set(landed);
    const start = scheduled.length;
    let changed = false;
    const decidedAt = Number.isFinite(planner.now()) ? new Date(planner.now()).toISOString() : '';
    const provenance = (entry: Fields, disposition: ProposalProvenance['disposition'], identity: string, hill?: string): ProposalProvenance[] =>
      typeof entry.id !== 'string' ? [] : [{
        proposalId: entry.id, identity, disposition, decidedAt, ...(passId && { plannerPass: passId }),
        ...(hill && { hill }), ...(typeof entry.whyNow === 'string' && { whyNow: entry.whyNow }),
      }];
    const proposalIdentity = (entry: Fields) => createHash('sha256').update(JSON.stringify(entry)).digest('hex');
    for (const entry of proposals) {
      if (!isRecord(entry)) throw new Error('Invalid proposals.json');
      if (entry.reason === 'needs-human') {
        pending.push(entry);
        continue;
      }
      changed = true;
      const entryId = entry.id;
      // The admitted state can already include this proposal even if cleanup was interrupted.
      if (typeof entryId === 'string' && admitted.has(entryId)) continue;
      const declaredHill = typeof entry.hill === 'string' ? entry.hill : undefined;
      let bounded: ProposedGoal | undefined;
      if (record && !(typeof entryId === 'string' && reserved.has(entryId))) {
        bounded = planner.target
          ? targetProposal(entry, known, (await readTree()).paths, planner.target.scope, planner.target.hillIds, available, dismissed)
          : Object.hasOwn(entry, 'contextFiles') ? boundedProposal(entry, known, (await readTree()).paths) : boundedProposal(entry, known);
      }
      const proposal = bounded && !hasInvalidExpectedOutput(bounded.checks) ? bounded : undefined;
      const decision = proposal && decideProposalAdmission(
        proposal, await readTree(), proposal.hill ?? planner.ambitionId ?? 'guide-refresh', planner.regressionChecks ?? [], planner.target,
      );
      const contract = decision?.contract;
      if (!proposal || !contract) {
        const budgetReason = decision?.budgetReason ?? null;
        pending.push(budgetReason === null ? { ...entry, reason: 'needs-human' }
          : { ...entry, reason: 'needs-human', detail: budgetReason });
        held.push(...provenance(entry, 'held', proposalIdentity(entry), declaredHill));
        if (typeof entryId === 'string') reserved.add(entryId);
        continue;
      }
      const { id, dependsOn } = proposal;
      stored.push({ ...contract, dependsOn });
      admitted.set(id, contract);
      scheduled.push({ id, dependsOn });
      known.add(id);
      const contractHash = planner.target ? targetGoalHash(contract as GoalContract) : goalHash(contract as GoalContract);
      taken.push(...provenance(entry, 'admitted', contractHash, declaredHill).map(item => ({ ...item, proposalId: id })));
      if (!parked.has(id)) available.add(id);
    }
    const added = scheduled.length > start;
    if (added) {
      planner.writeState('admitted.json', stored);
      // Admission is claimed only after admitted.json is durable.
      recordDecisions(taken, 'proposal.admitted');
      if (!planner.watch && record?.emptyPasses && scheduled.slice(start).some(goal =>
        !parked.has(goal.id) && goal.dependsOn.every(id => landed.has(id)))) {
        planner.writeState('planner.json', { ...record, emptyPasses: 0 });
      }
    }
    if (changed) planner.writeState('proposals.json', pending);
    recordDecisions(held, 'proposal.held');
    return { pending, added, reserved };
  }

  let reconcile = true;
  let plannedThisRun = false;
  let landedThisRun = false;
  let dispatched: string | undefined;
  let afterRejection: ReadonlySet<string> | undefined;
  for (;;) {
    const stop = operator?.boundary().stop;
    if (stop) return { line: `wait ${stop} ${stop === 'stopped' ? 'signal' : 'resume'}`, status: stop === 'paused' ? 1 : 0 };
    const landingTip = planner === undefined ? undefined : await planner.readTip();
    const previous = afterRejection;
    afterRejection = undefined;
    const landed: ReadonlySet<string> = previous ?? await io.readLanded(landingTip, known, admitted);
    if (dispatched !== undefined) {
      if (landed.has(dispatched)) landedThisRun = true;
      else failGoal(dispatched, new Error('goal did not land on main'));
    }
    dispatched = undefined;
    // Operator requests can arrive during the history scan. A fresh retry also
    // overrides the same-run failure guard until dispatch consumes the request.
    const boundary = operator?.boundary();
    if (boundary?.stop) continue;
    const parked = new Set([...failedThisRun, ...Object.keys(failures).filter(id => failures[id].count >= maxAttempts(id))]);
    for (const id of boundary?.retries ?? []) parked.delete(id);
    for (const id of boundary?.dismissed ?? []) parked.add(id);
    if (reconcile) {
      for (const id of parked) {
        if (known.has(id) && !landed.has(id) && !boundary?.dismissed.has(id)) resilience?.history?.escalate(id, undefined);
      }
      reconcile = false;
    }
    const recentDismissals = observeDismissed(boundary?.dismissed ?? new Set());
    const snapshot = loopSnapshot(scheduled, landed, parked, planner?.objective);
    // Keep the order among peers, but finish ready automatic siblings before
    // opening an approval wait on a candidate pinned to the current parent.
    let action = nextAction(snapshot);
    // Reuse a scan only to decide how to wait. A new dispatch always
    // needs fresh history, health and a verified pin.
    if (previous && action.kind === 'dispatch') continue;
    const approval = io.approvalLast;
    if (approval && action.kind === 'dispatch' && approval(action.taskId, admitted.get(action.taskId))) {
      const automatic = snapshot.tasks.find(task => task.state === 'ready' && !approval(task.id, admitted.get(task.id)));
      if (automatic) action = { kind: 'dispatch', taskId: automatic.id };
    }
    // Let unrelated ready work finish first. A first provider failure has no
    // failures.json row, but the unfinished goal still precedes new planning.
    const approvalWait = action.kind === 'dispatch' && approval?.(action.taskId, admitted.get(action.taskId));
    if ((action.kind !== 'dispatch' || approvalWait) && (planner?.target || io.retryAt || waitingForBudget.size)) {
      const retryable = scheduled.filter(({ id, dependsOn }) => failedThisRun.has(id) &&
        (!Object.hasOwn(failures, id) || failures[id].count < maxAttempts(id)) &&
        !landed.has(id) && !boundary?.dismissed.has(id) && dependsOn.every(dep => landed.has(dep)));
      if (retryable.length && (!approvalWait || retryable.some(({ id }) => !approval?.(id, admitted.get(id))))) {
        const wakeAt = Math.min(...retryable.map(({ id }) => retryTimes.get(id) ?? Infinity));
        const reason = retryable.every(({ id }) => waitingForBudget.has(id)) ? 'budget-exhausted' : 'retry-pending';
        const invalid = retryable.find(({ id }) => failedCategory.get(id) === 'review-invalid');
        const failed = invalid && planner?.continuous === true
          ? { goalId: invalid.id, category: 'review-invalid' } : undefined;
        return { ...skippedPlan(reason, resilience?.events, failed), status: 1,
          ...(Number.isFinite(wakeAt) && { wakeAt }) };
      }
    }
    if (action.kind === 'plan') {
      if (planner === undefined || landingTip === undefined) throw new Error('Planner is not configured');
      const saved = readList(planner.readState('proposals.json'), 'proposals.json');
      const last = readPassRecord(planner.readState('planner.json'));
      const before = { ambitionHash: hashObjective(planner.objective, planner.steering, planner.target?.sourceBudget), landingTip };
      const currentObjective = planner.readObjective();
      const current = currentObjective !== undefined && last?.ambitionHash === hashObjective(currentObjective, planner.steering, planner.target?.sourceBudget) &&
        last.landingTip === landingTip;
      let tree: Promise<PlannerTree> | undefined;
      const readTree = () => tree ??= Promise.resolve(planner.readTree(planner.target ? { tree: landingTip, prefix: '.' } : plannerTreeRequest(landingTip)))
        .then(result => {
          if ('paths' in result) return result;
          if (result.length === 0) return { paths: result, sizes: new Map<string, number>() };
          throw new Error('Planner tree requires landing-tip byte counts');
        });
      const { pending, added, reserved } = await admitProposals(planner, saved, current ? last : null, readTree, landed, parked, undefined, boundary?.dismissed);
      if (added) continue;
      if (planner.continuous && plannedThisRun) {
        return { line: 'yield supervised batch', status: 0, again: landedThisRun && !failedThisRun.size };
      }
      plannedThisRun = true;
      const existing = new Set([...known, ...reserved]);
      let plan: Awaited<ReturnType<typeof runPlan>>;
      let activity: ReturnType<EngineEvents['begin']> | undefined;
      try {
        const friction = parkedFriction(failures, maxAttempts).filter(({ id }) =>
          known.has(id) && !landed.has(id) && !boundary?.dismissed.has(id) && !boundary?.retries.has(id));
        plan = await runPlan({ ...planner, infer(route, prompt) {
          activity = usableEvents(resilience?.events)?.begin({ goalId: 'planner', contractHash: before.ambitionHash,
            attemptId: randomUUID(), attemptNumber: 1, strategy: 'direct', phase: 'planning',
            provider: route.provider, model: route.model, baseCommit: before.landingTip });
          return planner.planInWorkspace ? planner.planInWorkspace(landingTip, prompt) : planner.infer(route, prompt);
        } }, before, last, existing, landed, friction, pending, readTree, admitted, resilience?.events, boundary?.dismissed, recentDismissals);
        if (plan.rejected) {
          activity?.emit({ kind: 'plan.finished', outcome: 'rejected', category: 'invalid-reply',
            summary: 'Planner reply was invalid' });
        } else {
          activity?.emit({ kind: 'plan.finished', outcome: 'finished', category: plan.batch ? 'proposed' : 'empty',
            summary: plan.batch ? 'Planner returned proposals' : 'Planner returned no goals' });
        }
      } catch (error) {
        const failure = { outcome: 'failed', category: classifyFailure(error), summary: 'Planner pass failed' };
        if (activity) activity.emit({ kind: 'plan.finished', ...failure });
        else usableEvents(resilience?.events)?.emit({ kind: 'plan.failed', ...failure });
        const wakeAt = io.retryAt?.(failure.category);
        if (wakeAt !== undefined && !isCounted(failure.category)) {
          console.error(failureReason(error));
          return { line: 'wait planner provider', status: 1, wakeAt };
        }
        throw new PlannerPassError(failureReason(error), { cause: error });
      } finally {
        activity?.close();
      }
      if (plan.rejected) return { line: plan.line, status: 0 };
      const { line, batch } = plan;
      const passId = batch && 'pass-' + createHash('sha256').update(JSON.stringify([batch.record.ambitionHash, batch.record.landingTip, batch.record.finishedAt])).digest('hex').slice(0, 16);
      if (batch && (await admitProposals(planner, batch.proposals, batch.record, readTree, landed, parked, passId, boundary?.dismissed)).added) continue;
      return { ...finishLoop(action, snapshot), line, ...(planner.continuous && plan.wakeAt ? { wakeAt: plan.wakeAt } : {}) };
    }
    if (action.kind !== 'dispatch') return finishLoop(action, snapshot);
    try {
      const request = operator?.retry(action.taskId);
      if (operator) failures = parseFailures(state?.readFailures() ?? null);
      const count = Object.hasOwn(failures, action.taskId) ? failures[action.taskId].count : 0;
      const id = action.taskId;
      // A retry can disappear between scheduling and claiming it.
      if (operator && !request && count >= maxAttempts(id)) continue;
      // The lease has a single writer. Persist a provisional charge before
      // repair so a hard restart cannot buy another free dispatch. On failure
      // failGoal computes the final charge from the same pre-dispatch state.
      let charged = false;
      const onCounted = (error: unknown) => {
        if (charged || !state) return;
        state.writeState('failures.json', recordFailure(failures, id, failureReason(error), failedThisRun.has(id)));
        charged = true;
      };
      await io.runGoal(id, admitted.get(id), request?.guidance, count + 1 >= maxAttempts(id), request?.once, onCounted);
      if (charged) state!.writeState('failures.json', failures);
      dispatched = action.taskId;
    } catch (error) {
      failGoal(action.taskId, error);
      if ((error instanceof DeferredRepair ? error.cause : error) instanceof QueueChanged) {
        return { line: 'reload changed queue', status: 1, again: true };
      }
      // These typed failures precede the ref update. Let the scheduler
      // settle the finite queue without another full history walk.
      if (!planner && (error instanceof CommandStalledError || error instanceof NativeInferenceError ||
          (error instanceof EngineFailure &&
          (error.category === 'check-failed' || error.category === 'review-rejected')))) {
        afterRejection = landed;
      }
    }
  }
}

export async function readPlannerTree(repository: string, { tree, prefix }: ReturnType<typeof plannerTreeRequest>): Promise<PlannerTree> {
  const git = spawn(executable, [
    `--git-dir=${repository}`, 'ls-tree', '--full-tree', '-r', '-z', '--long', tree, '--', prefix,
  ], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' },
  });
  const exited = once(git, 'close').then(([code, signal]) => {
    if (code !== 0) throw new Error(`git ls-tree failed (${signal ?? code})`);
  });
  const readEntries = async () => {
    const chunks: Buffer[] = [];
    let bytesRead = 0;
    for await (const chunk of git.stdout) {
      if ((bytesRead += chunk.length) > 4 * 1024 * 1024) {
        git.kill();
        throw new Error('Planner tree exceeds its byte limit');
      }
      chunks.push(chunk);
    }
    const paths: string[] = [];
    const sizes = new Map<string, number>();
    for (const entry of Buffer.concat(chunks).toString('utf8').split('\0').slice(0, -1)) {
      const header = /^([0-7]{6}) (?:blob|commit) [0-9a-f]+ +([0-9]+|-)\t/.exec(entry);
      if (!header) throw new Error('Invalid git ls-tree entry');
      const path = entry.slice(header[0].length);
      if (header[1] !== '100644' && header[1] !== '100755') continue;
      paths.push(path);
      const bytes = Number(header[2]);
      if (!Number.isSafeInteger(bytes)) throw new Error('Invalid git ls-tree byte count');
      sizes.set(path, bytes);
    }
    return { paths, sizes };
  };
  const [entries] = await Promise.all([readEntries(), exited]);
  return entries;
}

function readTextFile(path: string): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}

export function repositoryLoopState(state: string, readText = readTextFile): StateIO {
  const readJson = (path: string) => parseJson(readText(path));
  function readStateFile<T>(file: StateFile, read: (path: string) => T): T | undefined {
    try {
      return read(join(state, file));
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    }
  }
  return {
    readFailures: () => readStateFile('failures.json', readText) ?? null,
    readPreventionTasks: () => derivePreventionTasks(state),
    readState: file => file === 'proposals.json'
      ? decodeSavedProposals(readStateFile(file, readText)) : readStateFile(file, readJson),
    writeState(file, value) {
      mkdirSync(state, { recursive: true, mode: 0o700 });
      const temporary = join(state, `.${file}-${randomUUID()}`);
      writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' });
      try {
        renameSync(temporary, join(state, file));
      } finally {
        rmSync(temporary, { force: true });
      }
    },
  };
}

export async function runRepositoryLoop(bareRepo: string, state: string, manifest: string, launch: () => object, signal?: AbortSignal): Promise<number> {
  return (await repositoryPass(bareRepo, state, manifest, launch, signal)).status;
}

export function watchSelf(repository: string, state: string, manifest: string, launch: () => object) {
  return watchRepository((signal, refresh) => repositoryPass(repository, state, manifest, launch, signal, refresh),
    state, watchInputs(repository, manifest));
}

function selfInputs(manifest: string) {
  const source = readGoalSource(manifest, readFileSync);
  const decoded = splitLoopManifest(source.input);
  const parsedQueue = parseQueue(Buffer.from(JSON.stringify(decoded.queue)), decoded.objective !== undefined);
  return { ...decoded, source, parsedQueue };
}

async function repositoryPass(bareRepo: string, state: string, manifest: string, launch: () => object,
  signal?: AbortSignal, refresh?: () => boolean): Promise<WatchPass> {
  const watch = !!refresh;
  const repository = resolve(bareRepo);
  const stateDir = checkTargetStoragePaths(repository, state);
  let inputs;
  try {
    inputs = selfInputs(manifest);
  } catch (error) {
    if (!watch || error instanceof UnsafeSteeringPath ||
        (error instanceof Error && 'code' in error && error.code !== 'ENOENT')) throw error;
    console.error('Waiting for corrected queue inputs:', failureReason(error));
    return { status: 1 };
  }
  const { goals, objective, queue, regressionChecks, source, parsedQueue } = inputs;
  const contractHash = (goal: GoalContract) => source.markdown.get(goal.id)?.contractHash ?? goalHash(goal);
  const manifestGoals = new Map(parsedQueue.goals.map(goal => [goal.id, goal]));
  const files = repositoryLoopState(stateDir);
  const trustedEntry = readFileSync(new URL('./main.ts', import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), 'maxxing-loop-'));
  try {
    const path = join(directory, 'manifest.json');
    const result = await withQueueState(stateDir, async lease => {
      lease.events.emit({ kind: 'engine.started', summary: 'Native loop started' });
      observeMarkdownQueue(stateDir, source, lease.events);
      const operator = openOperatorGate(stateDir, lease.events, signal, refresh);
      const planner: PlannerIO | undefined = objective === undefined ? undefined : {
        ...files,
        continuous: watch, watch,
        objective,
        ambitionId: parsedQueue.goals[0]?.ambitionId ?? 'guide-refresh',
        reviewer: parsedQueue.copilotReviewer,
        manifestGoals: parsedQueue.goals,
        regressionChecks,
        steering: source.steering,
        readTip: async () => (await pinGit(repository)).commit,
        readTree: request => readPlannerTree(repository, request),
        readObjective: () => {
          const current = readGoalSource(manifest, readFileSync);
          return current.steering?.steeringHash === source.steering?.steeringHash ? splitLoopManifest(current.input).objective : undefined;
        },
        infer: (route, prompt) => lease.connectivity.call(route, () => runInference(route, prompt)),
        now: Date.now,
      };
      let healthyTip: string | undefined;
      const lookup = (id: string, admitted: ReadonlyMap<string, Fields>) => {
        const goal = manifestGoals.get(id);
        if (goal !== undefined) return goal;
        const contract = admitted.get(id);
        return contract && parseQueue(Buffer.from(singleGoalManifest({ ...queue, goals: [contract] }, id))).goals[0];
      };
      const readLanded: LoopIO['readLanded'] = async (landingTip, goalIds, admitted) => {
        const git = await pinGit(repository);
        if (landingTip !== undefined && git.commit !== landingTip) throw new EngineFailure('superseded', 'Target changed while reading landed goals');
        if (git.commit !== healthyTip) {
          const landing = await git.landing();
          const goal = landing && lookup(landing.goal, admitted);
          if (landing && goal && landing.contractHash === contractHash(goal)) {
            const culprit = goal.language === 'typescript' ? git : await pinGit(repository, goal.language);
            if (culprit.commit !== git.commit) throw new EngineFailure('superseded', 'Landing changed before baseline health');
            const attempt = lease.newAttempt();
            const activity = lease.events.begin({ goalId: goal.id, contractHash: contractHash(goal), attemptId: attempt.id,
              attemptNumber: 1, strategy: 'direct', phase: 'health-checking', provider: 'local', model: 'local', baseCommit: git.commit });
            try {
              const recovered = await recoverBrokenLanding(culprit, (tree, phase) => {
                if (phase === 'rollback') activity.phase('rolling-back');
                // The culprit's acceptance check is not a regression check: its parent predates the change.
                return checkSelfHealthTree(repository, stateDir, culprit, tree, {
                  language: goal.language,
                  checks: phase === 'baseline' ? [...goal.checks, ...(regressionChecks ?? [])] : regressionChecks ?? [],
                }, trustedEntry, attempt, phase);
              }, lease.events, landing);
              if (recovered) throw new RollbackApplied(recovered);
            } finally { activity.close(); }
          }
          healthyTip = git.commit;
        }
        return readMainLanded(repository, goalIds, id => {
          const goal = lookup(id, admitted);
          if (!goal) throw new Error(`Missing goal contract ${id}`);
          return goal;
        }, git.commit, contractHash);
      };
      try {
        return await runLoop(goals, {
          readLanded,
          approvalLast: approvalOrder(parsedQueue.goals, source.steering, true),
          retryAt: watch ? watchRetry(lease.connectivity) : undefined,
          async runGoal(id, admitted, guidance, _final, once, onCounted) {
            const dispatchQueue = admitted === undefined ? queue : { ...queue, goals: [admitted] };
            writeFileSync(path, singleGoalManifest(dispatchQueue, id), { mode: 0o600 });
            await runQueue(bareRepo, stateDir, path, launch(), lease, { control: operator, steering: source.steering, markdown: source.markdown.get(id), guidance, once, onCounted });
          },
          reportFailure(id, error) {
            console.error(`Goal ${id} failed: ${failureReason(error)}`);
          },
        }, planner, files, lease, operator, id => source.markdown.get(id)?.maxAttempts ?? 2);
      } catch (error) {
        if (!(error instanceof RollbackApplied)) throw error;
        console.error(error.message);
        const { goal } = error.recovery;
        const failures = recordFailure(parseFailures(files.readFailures()), goal, error.message, false);
        files.writeState('failures.json', failures);
        if (failures[goal].count >= (source.markdown.get(goal)?.maxAttempts ?? 2)) lease.history.escalate(goal, undefined, 'health-failed');
        return { line: `wait rollback ${goal}`, status: 1 };
      }
    });
    console.log(watch && result.again ? 'Batch landed. Checking for more work.' : result.line);
    return result;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
