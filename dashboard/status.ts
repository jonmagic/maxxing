import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir, hostname, loadavg } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

export type GoalState = 'landed' | 'ready' | 'waiting' | 'failed' | 'parked';

export type GoalStatus = { id: string; title: string; state: GoalState; failures: number; commit: string | null; reason: string | null };

export type TargetRun = { store: string; state: string; manifest: string };
export type RunStatus = {
  name: string;
  goals: GoalStatus[];
  landings: Landing[];
};

export type Landing = { commit: string; goal: string; time: number };

export type Status = {
  host: string;
  time: number;
  load: number[];
  repo: { branch: string; commit: string; subject: string; time: number; ahead: number | null; changes: number };
  runs: RunStatus[];
  landings: Landing[];
};

type Json = Record<string, unknown>;

const run = promisify(execFile);
const home = homedir();
const documentCap = 1024 * 1024;

// Status leaves the machine, so shorten the home path and bound every line.
function tidy(text: string): string {
  return text.replaceAll(home, '~').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 320);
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

async function readJson(path: string, optional = false): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (optional && error?.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    const meta = await file.stat();
    if (!meta.isFile() || meta.size > documentCap) throw new Error('Invalid dashboard input');
    const { bytesRead, buffer } = await file.read(Buffer.alloc(documentCap + 1), 0, documentCap + 1, 0);
    if (bytesRead !== meta.size) throw new Error('Dashboard input changed while reading');
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await file.close();
  }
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

const landingFormat = '%h%x1f%H%x1f%P%x1f%ct%x1f%(trailers:key=Goal-Id,valueonly,separator=%x2c)%x1f%(trailers:key=Rollback-Of,valueonly,separator=%x2c)%x1e';

function readLandings(log: string): Landing[] {
  const rows = log.split('\x1e').map(entry => entry.replace(/^\n/, '').split('\x1f'))
    .filter(fields => fields.length === 6);
  const rolledBack = new Set(rows.filter(([, , parents, , goal, rollback]) =>
    goal === '' && /^[a-f0-9]{40}$/.test(rollback) && parents === rollback).map(([, , , , , rollback]) => rollback));
  return rows.filter(([, full, , , goal, rollback]) =>
    rollback === '' && !rolledBack.has(full) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(goal))
    .map(([commit, , , time, goal]) => ({ commit, goal: tidy(goal), time: Number(time) * 1000 }));
}

async function runStatus({ store, state, manifest }: TargetRun): Promise<RunStatus> {
  const [queue, admitted, failureState, { stdout }] = await Promise.all([
    readJson(manifest), readJson(join(state, 'admitted.json'), true), readJson(join(state, 'failures.json'), true),
    run('/usr/bin/git', [`--git-dir=${store}`, 'log', '--no-notes', '--no-show-signature',
      '--grep=^Goal-Id:', '--grep=^Rollback-Of:', `--format=${landingFormat}`, 'refs/heads/main', '--'], {
      env: { GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
      maxBuffer: documentCap, timeout: 5000,
    }),
  ]);
  const configured = record(queue).goals;
  if (!Array.isArray(configured) || (admitted !== undefined && !Array.isArray(admitted))) {
    throw new Error('Invalid dashboard goal list');
  }
  const landings = readLandings(stdout);
  const byGoal = new Map(landings.slice().reverse().map(landing => [landing.goal, landing]));
  const failures = record(failureState);
  const goals = [...configured, ...(admitted ?? [])].map(record).map((goal): GoalStatus => {
    const id = text(goal.id);
    const landed = byGoal.get(id);
    const failure = record(Object.hasOwn(failures, id) ? failures[id] : undefined);
    const failedRuns = count(failure.count);
    const blocked = Array.isArray(goal.dependsOn) && goal.dependsOn.some(dependency => !byGoal.has(dependency));
    return { id: tidy(id), title: tidy(text(goal.title)), commit: landed?.commit ?? null, failures: failedRuns,
      reason: !landed && failedRuns > 0 ? tidy(failureCategory(failure.reason)) : null,
      state: landed ? 'landed' : failedRuns >= 2 ? 'parked' : blocked ? 'waiting' : failedRuns > 0 ? 'failed' : 'ready' };
  });
  return { name: tidy(basename(store).replace(/\.git$/, '')), goals, landings: landings.slice(0, 12) };
}

export async function collectStatus(repo: string, targets: readonly TargetRun[] = []): Promise<Status> {
  const [repoState, runs, log] = await Promise.all([
    repoStatus(repo), Promise.all(targets.map(runStatus)),
    git(repo, ['log', '-80', `--format=${landingFormat}`]),
  ]);
  return { host: hostname(), time: Date.now(), load: loadavg(), repo: repoState, runs, landings: readLandings(log).slice(0, 12) };
}
