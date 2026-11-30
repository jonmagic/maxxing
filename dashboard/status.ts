import { execFile } from 'node:child_process';
import { open, readFile, readdir, stat } from 'node:fs/promises';
import { homedir, hostname, loadavg } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

export type GoalState = 'landed' | 'running' | 'ready' | 'waiting' | 'parked' | 'queued';

export type GoalStatus = { id: string; title: string; state: GoalState; rounds: number; commit: string | null };

export type LaneStatus = {
  name: string;
  runner: string;
  language: string;
  builder: string;
  running: boolean;
  calls: number;
  maxCalls: number;
  maxRounds: number;
  goals: GoalStatus[];
  log: string[];
  updated: number | null;
};

export type Landing = { commit: string; goal: string; subject: string; time: number };

export type Status = {
  host: string;
  time: number;
  load: number[];
  repo: { branch: string; commit: string; subject: string; time: number; ahead: number | null; changes: number };
  lanes: LaneStatus[];
  landings: Landing[];
};

type Json = Record<string, unknown>;

const run = promisify(execFile);
const home = homedir();
const logBytes = 16 * 1024;
const logLines = 14;

// Status leaves the machine, so shorten the home path and bound every line.
function tidy(text: string): string {
  return text.replaceAll(home, '~').slice(0, 320);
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

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
}

async function list(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort();
  } catch {
    return [];
  }
}

async function tail(path: string): Promise<{ lines: string[]; updated: number | null }> {
  try {
    const { size, mtimeMs } = await stat(path);
    const file = await open(path, 'r');
    try {
      const length = Math.min(size, logBytes);
      const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
      const lines = buffer.toString('utf8').split('\n').filter(line => line.trim() !== '');
      return { lines: lines.slice(-logLines).map(tidy), updated: mtimeMs };
    } finally {
      await file.close();
    }
  } catch {
    return { lines: [], updated: null };
  }
}

async function git(repo: string, args: string[]): Promise<string> {
  // Optional locks stay off so a status read never contends with a running queue.
  const { stdout } = await run('git', ['-C', repo, ...args], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: 1024 * 1024,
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

async function landings(repo: string): Promise<Landing[]> {
  const format = '%h%x1f%s%x1f%ct%x1f%(trailers:key=Goal-Id,valueonly,separator=%x2c)%x1e';
  const log = await git(repo, ['log', '-80', `--format=${format}`]);
  return log.split('\x1e').map(entry => entry.trim().split('\x1f'))
    .filter(fields => fields.length === 4 && fields[3] !== '')
    .slice(0, 12)
    .map(([commit, subject, time, goal]) => ({ commit, goal: tidy(goal), subject: tidy(subject), time: Number(time) * 1000 }));
}

// A lane is a directory under implementations/<language>/bin that holds lane.json.
// The campaign driver reads backlog.json there and writes status.json and drive.log.
async function laneStatus(directory: string, name: string, drivers: Set<string>): Promise<LaneStatus | undefined> {
  const config = await readJson(join(directory, 'lane.json'));
  if (config === undefined) return undefined;
  const settings = record(config);
  const state = record(await readJson(join(directory, 'status.json')));
  const recorded = record(state.goals);
  const backlog = await readJson(join(directory, 'backlog.json'));
  const briefs = Array.isArray(backlog) ? backlog.map(record) : [];
  // A killed driver leaves its file behind, so the recorded process must still be a driver.
  const pid = await readFile(join(directory, 'driver.pid'), 'utf8').then(text => text.trim(), () => '');
  const running = pid !== '' && drivers.has(pid);
  const builder = record(settings.builder);
  const runner = (Array.isArray(settings.runner) ? settings.runner : []).map(part => text(part))
    .map(part => /implementations\/([a-z]+)\//.exec(part)?.[1]).find(Boolean) ?? 'unknown';
  let active = running;
  const goals = briefs.map((brief): GoalStatus => {
    const id = text(brief.id);
    const entry = record(recorded[id]);
    let goalState: GoalState = Object.hasOwn(recorded, id) ? 'ready' : 'queued';
    if (entry.state === 'landed' || entry.state === 'parked' || entry.state === 'waiting') {
      goalState = entry.state;
    } else if (active) {
      goalState = 'running';
      active = false;
    }
    return { id: tidy(id), title: tidy(text(brief.title)), state: goalState, rounds: count(entry.rounds),
      commit: typeof entry.commit === 'string' ? entry.commit.slice(0, 7) : null };
  });
  const { lines, updated } = await tail(join(directory, 'drive.log'));
  return {
    name, runner, language: text(briefs[0]?.language, 'unknown'),
    builder: `${text(builder.model, 'unknown')} (${text(builder.effort, '?')})`,
    running, calls: count(state.calls), maxCalls: count(settings.maxCalls), maxRounds: count(settings.maxRounds),
    goals, log: lines, updated,
  };
}

async function lanes(repo: string): Promise<LaneStatus[]> {
  const { stdout } = await run('/bin/ps', ['-axo', 'pid=,command='], { maxBuffer: 4 * 1024 * 1024 });
  const drivers = new Set(stdout.split('\n').map(line => /^\s*(\d+) .*\bdrive\.ts\b/.exec(line)?.[1] ?? '').filter(Boolean));
  const root = join(repo, 'implementations');
  const found: LaneStatus[] = [];
  for (const language of await list(root)) {
    const bin = join(root, language, 'bin');
    for (const name of await list(bin)) {
      const lane = await laneStatus(join(bin, name), name, drivers);
      if (lane) found.push(lane);
    }
  }
  return found.sort((a, b) => Number(b.running) - Number(a.running) || (b.updated ?? 0) - (a.updated ?? 0));
}

export async function collectStatus(repo: string): Promise<Status> {
  const [repoState, laneStates, landed] = await Promise.all([repoStatus(repo), lanes(repo), landings(repo)]);
  return { host: hostname(), time: Date.now(), load: loadavg(), repo: repoState, lanes: laneStates, landings: landed };
}
