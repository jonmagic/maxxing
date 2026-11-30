import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { parseJson, parseQueue } from './native_contracts.ts';
import { executable, pinGit } from './native_git.ts';
import { runQueue } from './native_queue.ts';
import { nextAction, reconcile } from './native_scheduler.ts';
import type { Action, Snapshot } from './native_scheduler.ts';

type Goal = { id: string; dependsOn: readonly string[] };
type Fields = Record<string, unknown>;
type Result = { line: string; status: 0 | 1 };
type LoopIO = {
  readLanded(): ReadonlySet<string> | Promise<ReadonlySet<string>>;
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
  return { goals, queue: { ...input, goals: queueGoals } };
}

export function singleGoalManifest(queue: { goals: readonly Fields[] }, id: string): string {
  const goal = queue.goals.find(goal => goal.id === id);
  if (!goal) throw new Error(`Unknown loop goal ${id}`);
  return JSON.stringify({ ...queue, goals: [goal] });
}

export function loopSnapshot(
  goals: readonly Goal[], landed: ReadonlySet<string>, parked: ReadonlySet<string>,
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
  return { tasks, slots: 1, running: 0, tipHealthy: true, paused: false, plannerAllowed: false };
}

export function finishLoop(action: Exclude<Action, { kind: 'dispatch' }>, snapshot: Snapshot): Result {
  return {
    line: action.kind === 'wait' ? `wait ${action.reason} ${action.wakeOn}` : action.kind,
    status: snapshot.tasks.every(task => task.state === 'landed') ? 0 : 1,
  };
}

export async function runLoop(goals: readonly Goal[], io: LoopIO): Promise<Result> {
  const parked = new Set<string>();
  let dispatched: string | undefined;
  for (;;) {
    const landed = await io.readLanded();
    if (dispatched !== undefined && !landed.has(dispatched)) {
      parked.add(dispatched);
      io.reportFailure(dispatched, new Error('goal did not land on main'));
    }
    dispatched = undefined;
    const snapshot = loopSnapshot(goals, landed, parked);
    const action = nextAction(snapshot);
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

async function readMainLanded(repository: string, goalIds: ReadonlySet<string>): Promise<ReadonlySet<string>> {
  const { commit } = await pinGit(repository);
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

export async function runRepositoryLoop(bareRepo: string, state: string, manifest: string, launch: () => object): Promise<number> {
  const repository = resolve(bareRepo);
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(manifest));
  const { goals, queue } = splitLoopManifest(parseJson(source));
  parseQueue(Buffer.from(JSON.stringify(queue)));
  const goalIds = new Set(goals.map(goal => goal.id));
  const directory = mkdtempSync(join(tmpdir(), 'maxxing-loop-'));
  try {
    const path = join(directory, 'manifest.json');
    const result = await runLoop(goals, {
      readLanded: () => readMainLanded(repository, goalIds),
      async runGoal(id) {
        writeFileSync(path, singleGoalManifest(queue, id), { mode: 0o600 });
        await runQueue(bareRepo, state, path, launch());
      },
      reportFailure(id, error) {
        console.error(`Goal ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
      },
    });
    console.log(result.line);
    return result.status;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
