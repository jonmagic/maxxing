import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';

// Reads Maxxing landings from a target repository's Git history. A landing is a commit with a Goal-Id trailer; a
// later commit with `Rollback-Of: <sha>` removes that landing from the effective history.
export type LandingFile = Readonly<{ path: string; added: number; deleted: number }>;
export type Landing = Readonly<{
  commit: string;
  time: number;
  subject: string;
  goalId: string;
  ambitionId?: string;
  contractHash?: string;
  attemptId?: string;
  files: readonly LandingFile[];
}>;
export type LandingHistory = Readonly<{
  branch?: string;
  tip?: string;
  landings: readonly Landing[];
  rolledBack: readonly string[];
  truncated: boolean;
  error?: string;
}>;
export type GitRunner = (args: readonly string[]) => string;
export type ReadLandingsOptions = Readonly<{ ref?: string; limit?: number; timeoutMs?: number; git?: GitRunner }>;

export const gitExecutable = '/Library/Developer/CommandLineTools/usr/bin/git';
const recordSeparator = '\x1e';
const fieldSeparator = '\x1f';

export function gitEnvironment(): NodeJS.ProcessEnv {
  return {
    HOME: process.env.HOME ?? '/', PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
  };
}

export function gitRunner(target: string, timeoutMs = 10_000): GitRunner {
  return args => execFileSync(gitExecutable, ['-C', target, '-c', 'core.quotePath=false', ...args], {
    encoding: 'utf8', env: gitEnvironment(), timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function parseTrailers(text: string): Readonly<Record<string, string>> {
  const fields: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Za-z][A-Za-z0-9-]*):\s*(.*?)\s*$/.exec(line);
    if (match && !Object.hasOwn(fields, match[1])) fields[match[1]] = match[2];
  }
  return Object.freeze(fields);
}

function parseNumstat(text: string): LandingFile[] {
  const files: LandingFile[] = [];
  for (const line of text.split('\n')) {
    const match = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line);
    if (match) files.push(Object.freeze({ path: match[3], added: match[1] === '-' ? 0 : Number(match[1]), deleted: match[2] === '-' ? 0 : Number(match[2]) }));
  }
  return files;
}

// Parses `git log` output made with landingLogArgs. Exported so fixtures can test parsing without Git.
export function parseLandingLog(output: string): Readonly<{ landings: Landing[]; rolledBack: string[]; scanned: number }> {
  const landings: Landing[] = [];
  const rolledBack = new Set<string>();
  let scanned = 0;
  for (const record of output.split(recordSeparator)) {
    if (!record.trim()) continue;
    const [commit, time, subject, trailerText, numstat] = record.split(fieldSeparator);
    if (!/^[0-9a-f]{40,64}$/.test(commit ?? '')) continue;
    scanned++;
    const trailers = parseTrailers(trailerText ?? '');
    const rollback = trailers['Rollback-Of'];
    if (rollback && /^[0-9a-f]{40,64}$/.test(rollback)) {
      rolledBack.add(rollback);
      continue;
    }
    let goalIdLines = 0;
    let contractHashLines = 0;
    for (const line of (trailerText ?? '').split('\n')) {
      const name = /^([A-Za-z][A-Za-z0-9-]*):\s*(.*?)\s*$/.exec(line)?.[1].toLowerCase();
      if (name === 'goal-id') goalIdLines++;
      else if (name === 'contract-hash') contractHashLines++;
    }
    if (goalIdLines > 1 || contractHashLines > 1) continue;
    const goalId = trailers['Goal-Id'];
    if (!goalId) continue;
    landings.push(Object.freeze({
      commit, time: Number(time) || 0, subject: subject ?? '', goalId,
      ...(trailers['Ambition-Id'] ? { ambitionId: trailers['Ambition-Id'] } : {}),
      ...(trailers['Contract-Hash'] ? { contractHash: trailers['Contract-Hash'] } : {}),
      ...(trailers['Attempt-Id'] ? { attemptId: trailers['Attempt-Id'] } : {}),
      files: Object.freeze(parseNumstat(numstat ?? '')),
    }));
  }
  // Rollbacks apply regardless of record order, so a marker listed before its target still suppresses it.
  return { landings: landings.filter(landing => !rolledBack.has(landing.commit)), rolledBack: [...rolledBack], scanned };
}

export function landingLogArgs(ref: string, limit: number): string[] {
  return ['log', '--first-parent', '--no-renames', '--no-color', `--max-count=${limit}`,
    `--format=${recordSeparator}%H${fieldSeparator}%ct${fieldSeparator}%s${fieldSeparator}%(trailers:only,unfold)${fieldSeparator}`,
    '--numstat', ref, '--'];
}

// Never throws for Git problems: a missing, empty, or slow repository yields an empty history with an error string so
// operator status can still render the rest of the snapshot.
export function readLandings(target: string, options: ReadLandingsOptions = {}): LandingHistory {
  const limit = Math.max(1, Math.min(options.limit ?? 500, 5000));
  if (!options.git && !lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) {
    return Object.freeze({ landings: Object.freeze([]), rolledBack: Object.freeze([]), truncated: false, error: 'target is not a directory' });
  }
  const git = options.git ?? gitRunner(target, options.timeoutMs);
  const ref = options.ref ?? 'HEAD';
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref) || ref.includes('..')) throw new Error(`Invalid Git ref ${JSON.stringify(ref)}`);
  try {
    const tip = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
    let branch: string | undefined;
    try {
      branch = git(['symbolic-ref', '--quiet', '--short', ref === 'HEAD' ? 'HEAD' : `refs/heads/${ref}`]).trim() || undefined;
    } catch {
      branch = ref === 'HEAD' ? undefined : ref;
    }
    const parsed = parseLandingLog(git(landingLogArgs(tip, limit)));
    return Object.freeze({
      ...(branch ? { branch } : {}), tip, landings: Object.freeze(parsed.landings), rolledBack: Object.freeze(parsed.rolledBack),
      truncated: parsed.scanned >= limit,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return Object.freeze({ landings: Object.freeze([]), rolledBack: Object.freeze([]), truncated: false, error: `git: ${message}` });
  }
}

// A goal counts as landed when one landing has the goal's own ID and one of its current contract hashes, so editing a
// goal's contract makes it runnable again. Landings without a Contract-Hash trailer, and goals with no known hash,
// match by Goal-Id alone.
export function landedGoalIds(landings: readonly Landing[], goals: readonly Readonly<{ id: string; contractHashes: readonly string[] }>[]): Set<string> {
  const hashesById = new Map<string, Set<string>>();
  const hashlessById = new Set<string>();
  for (const landing of landings) {
    if (landing.contractHash) {
      const hashes = hashesById.get(landing.goalId);
      if (hashes) hashes.add(landing.contractHash);
      else hashesById.set(landing.goalId, new Set([landing.contractHash]));
    } else hashlessById.add(landing.goalId);
  }
  const landed = new Set<string>();
  for (const goal of goals) {
    const hashes = hashesById.get(goal.id);
    const matched = goal.contractHashes.length
      ? goal.contractHashes.some(hash => hashes?.has(hash) === true) || hashlessById.has(goal.id)
      : hashesById.has(goal.id) || hashlessById.has(goal.id);
    if (matched) landed.add(goal.id);
  }
  return landed;
}
