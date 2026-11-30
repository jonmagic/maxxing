import { execFileSync, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export type Goal = {
  id: string;
  ambitionId: string;
  title: string;
  language: string;
  body: string;
  editableFiles: string[];
  contextFiles: string[];
  checks: unknown;
};

// A brief is a goal the operator has not finished writing: the driver drafts the body from the intent.
export type Brief = Omit<Goal, 'body'> & {
  body?: string;
  intent?: string;
  references?: string[];
  signatures?: string[];
  amendable?: boolean;
  dependsOn?: string[];
};

export type LaneConfig = {
  repo: string;
  copilot: string;
  builder: { model: string; effort: string };
  runner: [string, ...string[]];
  queue: { copilotReviewer: { model: string }; [key: string]: unknown };
  instructions: string;
  guides?: string[];
  maxCalls: number;
  maxRounds: number;
  maxCandidateBytes?: number;
  maxNewFileLines?: number;
  maxReferenceLines?: number;
  // A lane for another repository: the runner's run-target command and the operator's settings file.
  targetSettings?: string;
  escalate?: { claude: string; model: string; afterRound: number };
  precheck?: Precheck;
  languages?: Record<string, LanguageSettings>;
};

export type Precheck = {
  root: string;
  env?: Record<string, string>;
  format?: [string, ...string[]];
  check: [string, ...string[]];
};

// One runner may land several languages, each with its own conventions and precheck.
export type LanguageSettings = { instructions?: string; guides?: string[]; precheck?: Precheck };

export type GoalRecord = { rounds: number; state: 'ready' | 'waiting' | 'landed' | 'parked'; commit?: string };

export type Status = {
  calls: number;
  goals: Record<string, GoalRecord>;
  target?: string;
  targets?: number;
  escalations?: number;
};

export type Lane = {
  dir: string;
  cfg: LaneConfig;
  repo: string;
  status: Status;
  save(): void;
  log(message: string): void;
};

export type Files = Map<string, string | null>;

export const maxBuffer = 64 * 1024 * 1024;

// Thrown for an expected stop, such as an exhausted call budget or a failed replay.
export class CampaignExit extends Error {}

// The path this process was started with. A package manager can remove the resolved,
// versioned path during an upgrade while the path the operator typed keeps working.
export function nodePath(): string {
  return isAbsolute(process.argv0) ? process.argv0 : process.execPath;
}

export function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

export function readJson(path: string): unknown {
  return JSON.parse(readText(path));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function splitLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function exitStatus(result: Pick<SpawnSyncReturns<unknown>, 'status' | 'error'>): number {
  if (result.error) throw result.error;
  return result.status ?? -1;
}

export function openLane(directory: string): Lane {
  const dir = realpathSync(directory);
  const cfg = readJson(join(dir, 'lane.json')) as LaneConfig;
  const statusPath = join(dir, 'status.json');
  const status = existsSync(statusPath) ? readJson(statusPath) as Status : { calls: 0, goals: {} };
  return {
    dir, cfg, repo: cfg.repo, status,
    save() {
      writeFileSync(statusPath, `${JSON.stringify(status, null, 2)}\n`);
    },
    log(message) {
      const line = `${new Date().toTimeString().slice(0, 8)} ${message}\n`;
      process.stdout.write(line);
      appendFileSync(join(dir, 'drive.log'), line);
    },
  };
}

export function languageSettings(lane: Lane, language: string): Required<Omit<LanguageSettings, 'precheck'>> & { precheck?: Precheck } {
  const { cfg } = lane;
  const specific = cfg.languages?.[language];
  if (cfg.languages && !specific) throw new CampaignExit(`lane.json has no settings for ${language} goals`);
  return {
    instructions: specific?.instructions ?? cfg.instructions,
    guides: specific?.guides ?? cfg.guides ?? [],
    precheck: specific ? specific.precheck : cfg.precheck,
  };
}

export function git(lane: Lane, args: string[], cwd = lane.repo): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer, stdio: 'pipe' }).trim();
}

export function show(lane: Lane, path: string, commit = 'HEAD'): string | null {
  const result = spawnSync('git', ['show', `${commit}:${path}`], { cwd: lane.repo, encoding: 'utf8', maxBuffer });
  return exitStatus(result) === 0 ? result.stdout : null;
}
