import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { parseJson, parseQueue } from './native_contracts.ts';
import { executable, pinGit } from './native_git.ts';
import { runInference } from './native_inference.ts';
import { planPrompt } from './native_planner.ts';
import { passAllowed, recordPass, settlePass, type PassRecord } from './native_planner_pass.ts';
import { runQueue } from './native_queue.ts';
import { nextAction, reconcile } from './native_scheduler.ts';
import type { Action, Snapshot } from './native_scheduler.ts';

type Goal = { id: string; dependsOn: readonly string[] };
type Fields = Record<string, unknown>;
type Result = { line: string; status: 0 | 1 };
type PlannerFile = 'planner.json' | 'proposals.json';
type PlannerIO = {
  objective: string;
  reviewer: Parameters<typeof runInference>[0];
  readTip(): string | Promise<string>;
  readObjective(): string | undefined;
  infer: typeof runInference;
  now(): number;
  readState(file: PlannerFile): unknown;
  writeState(file: PlannerFile, value: PassRecord | readonly unknown[]): void;
};
type LoopIO = {
  readLanded(landingTip?: string): ReadonlySet<string> | Promise<ReadonlySet<string>>;
  runGoal(id: string): void | Promise<void>;
  reportFailure(id: string, error: unknown): void;
};

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function splitLoopManifest(input: unknown) {
  if (!isRecord(input) || !Array.isArray(input.goals)) {
    throw new Error('Loop manifest requires a goals array');
  }
  const { objective: value, ...queue } = input;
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
  for (const goal of goals) {
    for (const dependency of goal.dependsOn) {
      if (!ids.has(dependency)) throw new Error(`Unknown dependency ${dependency} for ${goal.id}`);
    }
  }
  return { goals, objective, queue: { ...queue, goals: queueGoals } };
}

export function singleGoalManifest(queue: { goals: readonly Fields[] }, id: string): string {
  const goal = queue.goals.find(goal => goal.id === id);
  if (!goal) throw new Error(`Unknown loop goal ${id}`);
  return JSON.stringify({ ...queue, goals: [goal] });
}

export function loopSnapshot(
  goals: readonly Goal[], landed: ReadonlySet<string>, parked: ReadonlySet<string>, objective?: string,
): Snapshot {
  const tasks = reconcile(goals.map(goal => ({
    ...goal,
    state: goal.dependsOn.length ? 'waiting' : 'ready',
    rounds: 0,
    maxRounds: 1,
  })), landed);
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
        typeof finishedAt === 'number' && typeof emptyPasses === 'number') {
      return { ambitionHash, landingTip, finishedAt, emptyPasses };
    }
  }
  throw new Error('Invalid planner.json');
}

const hashObjective = (objective: string) => createHash('sha256').update(objective).digest('hex');

async function runPlan(
  planner: PlannerIO, landingTip: string, goals: readonly Goal[], landed: ReadonlySet<string>,
  parked: ReadonlySet<string>,
): Promise<string> {
  const before = { ambitionHash: hashObjective(planner.objective), landingTip };
  const last = readPassRecord(planner.readState('planner.json'));
  const decision = passAllowed(last, before, planner.now(), { cooldownMs: 10 * 60 * 1000, emptyPassLimit: 3 });
  if (!decision.allowed) return `plan skipped: ${decision.reason}`;
  const existingIds = goals.map(goal => goal.id);
  const raw = await planner.infer(planner.reviewer, planPrompt({
    objective: planner.objective, existingIds, recentLandings: [...landed], friction: [...parked],
  }));
  const after = {
    landingTip: await planner.readTip(),
    ambitionHash: hashObjective(planner.readObjective() ?? ''),
  };
  const outcome = settlePass(before, after, raw, new Set(existingIds));
  const record = recordPass(last, before, outcome, planner.now());
  if (outcome.kind === 'proposed') {
    const prior = planner.readState('proposals.json');
    if (prior !== undefined && !Array.isArray(prior)) throw new Error('Invalid proposals.json');
    planner.writeState('proposals.json', [...(prior ?? []), ...outcome.goals]);
  }
  planner.writeState('planner.json', record);
  if (outcome.kind === 'proposed') return `planned ${outcome.goals.length} proposals`;
  if (outcome.kind === 'empty') return `planned none: ${outcome.reason}`;
  throw new Error(outcome.kind === 'stale' ? 'Planner pass became stale' : 'Invalid planner reply');
}

export async function runLoop(goals: readonly Goal[], io: LoopIO, planner?: PlannerIO): Promise<Result> {
  const parked = new Set<string>();
  let dispatched: string | undefined;
  for (;;) {
    const landingTip = planner === undefined ? undefined : await planner.readTip();
    const landed = await io.readLanded(landingTip);
    if (dispatched !== undefined && !landed.has(dispatched)) {
      parked.add(dispatched);
      io.reportFailure(dispatched, new Error('goal did not land on main'));
    }
    dispatched = undefined;
    const snapshot = loopSnapshot(goals, landed, parked, planner?.objective);
    const action = nextAction(snapshot);
    if (action.kind === 'plan') {
      if (planner === undefined || landingTip === undefined) throw new Error('Planner is not configured');
      return { ...finishLoop(action, snapshot), line: await runPlan(planner, landingTip, goals, landed, parked) };
    }
    if (action.kind !== 'dispatch') return finishLoop(action, snapshot);
    try {
      await io.runGoal(action.taskId);
      dispatched = action.taskId;
    } catch (error) {
      parked.add(action.taskId);
      io.reportFailure(action.taskId, error);
    }
  }
}

export async function readLandedTrailers(chunks: AsyncIterable<Buffer>, goalIds: ReadonlySet<string>) {
  const landed = new Set<string>();
  const decoder = new StringDecoder('utf8');
  let pending = '';
  function record(value: string) {
    const id = value.trim();
    if (goalIds.has(id)) landed.add(id);
  }
  for await (const chunk of chunks) {
    const fields = (pending + decoder.write(chunk)).split('\0');
    pending = fields.pop() ?? '';
    for (const field of fields) record(field);
  }
  record(pending + decoder.end());
  return landed;
}

async function readMainLanded(
  repository: string, goalIds: ReadonlySet<string>, landingTip?: string,
): Promise<ReadonlySet<string>> {
  const commit = landingTip ?? (await pinGit(repository)).commit;
  const git = spawn(executable, [
    `--git-dir=${repository}`, 'log', '--no-notes', '--no-show-signature', '-z',
    '--format=%(trailers:key=Goal-Id,valueonly,separator=%x00)', commit, '--',
  ], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' },
  });
  const exited = once(git, 'close').then(([code, signal]) => {
    if (code !== 0) throw new Error(`git log failed (${signal ?? code})`);
  });
  const [landed] = await Promise.all([readLandedTrailers(git.stdout, goalIds), exited]);
  return landed;
}

function plannerReviewer(queue: unknown): PlannerIO['reviewer'] {
  const route = isRecord(queue)
    ? queue.copilotReviewer ?? (isRecord(queue.routes) ? queue.routes.copilotReviewer : undefined)
    : undefined;
  if (isRecord(route)) {
    const { provider, model, effort } = route;
    if ((provider === 'copilot' || provider === 'openai') && typeof model === 'string' && typeof effort === 'string') {
      return { provider, model, effort };
    }
  }
  throw new Error('Queue has no copilotReviewer route');
}

function readJsonFile(path: string): unknown {
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
  return parseJson(source);
}

export async function runRepositoryLoop(bareRepo: string, state: string, manifest: string, launch: () => object): Promise<number> {
  const repository = resolve(bareRepo);
  const { goals, objective, queue } = splitLoopManifest(readJsonFile(manifest));
  const parsedQueue = parseQueue(Buffer.from(JSON.stringify(queue)));
  const planner: PlannerIO | undefined = objective === undefined ? undefined : {
    objective,
    reviewer: plannerReviewer(parsedQueue),
    readTip: async () => (await pinGit(repository)).commit,
    readObjective: () => splitLoopManifest(readJsonFile(manifest)).objective,
    infer: runInference,
    now: Date.now,
    readState(file) {
      try {
        return readJsonFile(join(state, file));
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
        throw error;
      }
    },
    writeState(file, value) {
      mkdirSync(state, { recursive: true, mode: 0o700 });
      writeFileSync(join(state, file), JSON.stringify(value) + '\n', { mode: 0o600 });
    },
  };
  const goalIds = new Set(goals.map(goal => goal.id));
  const directory = mkdtempSync(join(tmpdir(), 'maxxing-loop-'));
  try {
    const path = join(directory, 'manifest.json');
    const result = await runLoop(goals, {
      readLanded: landingTip => readMainLanded(repository, goalIds, landingTip),
      async runGoal(id) {
        writeFileSync(path, singleGoalManifest(queue, id), { mode: 0o600 });
        await runQueue(bareRepo, state, path, launch());
      },
      reportFailure(id, error) {
        console.error(`Goal ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
      },
    }, planner);
    console.log(result.line);
    return result.status;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
