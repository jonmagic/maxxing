import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CampaignExit, exitStatus, git, isRecord, languageSettings, maxBuffer, nodePath, readJson, readText, show, splitLines,
} from './lane.ts';
import type { Files, Goal, Lane } from './lane.ts';

export type DiagnosticKind = 'review' | 'gate' | 'runner' | 'driver';
type Diagnosis = [kind: DiagnosticKind, diagnostic: string];
type AttemptResult = [tip: string, kind: null, diagnostic: null] | [tip: null, ...Diagnosis];

type Receipt = {
  results: {
    passed: boolean;
    kind: string;
    args: string[];
    termination: string | null;
    exitCode: number | null;
    stdout: string;
    stderr: string;
  }[];
};

// Lanes running in parallel share the checkout, so only one at a time may submit and fast-forward main.
export function withLandingLock<T>(lane: Lane, work: () => T): T {
  const lock = join(git(lane, ['rev-parse', '--absolute-git-dir']), 'maxxing-landing.lock');
  for (let waited = 0; ; waited++) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, 'pid'), `${process.pid}\n`);
      break;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      let holder = 0;
      try { holder = Number(readText(join(lock, 'pid'))); } catch { holder = 0; }
      let alive = holder > 0;
      if (alive) { try { process.kill(holder, 0); } catch { alive = false; } }
      if (!alive && waited > 2) rmSync(lock, { recursive: true, force: true });
      if (waited === 1) lane.log('  waiting for another lane to finish landing');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_000);
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function ensureTarget(lane: Lane): [target: string, head: string] {
  const head = git(lane, ['rev-parse', 'HEAD']);
  const current = lane.status.target;
  if (current && existsSync(current) && git(lane, ['rev-parse', 'refs/heads/main'], current) === head) {
    return [current, head];
  }
  const number = (lane.status.targets ?? 0) + 1;
  const target = join(lane.dir, `target.${number}.git`);
  execFileSync('git', ['init', '-q', '--bare', '--template=', '--initial-branch=main', target], {
    stdio: 'inherit', maxBuffer,
  });
  execFileSync('git', [
    '-C', target, '-c', 'maintenance.auto=false', 'fetch', '-q', '--no-tags', '--no-write-fetch-head',
    // Seed from the checked-out branch, which for another repository's lane is a working branch.
    lane.repo, `${git(lane, ['rev-parse', 'HEAD'])}:refs/heads/main`,
  ], { stdio: 'inherit', maxBuffer });
  lane.status.target = target;
  lane.status.targets = number;
  lane.save();
  lane.log(`seeded ${basename(target)} at ${head.slice(0, 7)}`);
  return [target, head];
}

function shellQuote(text: string): string {
  return `'${text.replaceAll('\'', '\'"\'"\'')}'`;
}

function writeScript(path: string, script: string): void {
  writeFileSync(path, script, { mode: 0o755 });
  chmodSync(path, 0o755);
}

export function ensureProviders(lane: Lane): void {
  const bin = join(lane.dir, 'bin');
  const disabled = join(lane.dir, 'disabled');
  mkdirSync(join(bin, 'records'), { recursive: true });
  mkdirSync(disabled, { recursive: true });
  const shim = fileURLToPath(new URL('./shim.ts', import.meta.url));
  writeScript(join(bin, 'copilot'),
    '#!/bin/sh\nMAXXING_SHIM_DIR="$(cd "$(dirname "$0")" && pwd)"\nexport MAXXING_SHIM_DIR\n' +
    `exec ${shellQuote(nodePath())} --disable-warning=ExperimentalWarning ${shellQuote(shim)} "$@"\n`);
  writeFileSync(join(bin, 'settings.json'), `${JSON.stringify({
    copilot: lane.cfg.copilot,
    builder: lane.cfg.builder.model,
    reviewer: lane.cfg.queue.copilotReviewer.model,
  }, null, 2)}\n`);
  const script = `#!/bin/sh\ntouch ${shellQuote(join(disabled, 'provider-called'))}\nexit 1\n`;
  for (const name of ['copilot', 'codex']) writeScript(join(disabled, name), script);
}

// The runner reports every provider failure in the same words, so prove the stand-in
// starts before a failure is blamed on a candidate.
export function checkProviders(lane: Lane): void {
  const result = spawnSync(join(lane.dir, 'bin', 'copilot'), ['--ping'], { encoding: 'utf8', timeout: 15_000 });
  if (result.status !== 0 || result.stdout.trim() !== 'ok') {
    const detail = (result.stderr || String(result.error ?? '')).trim().slice(-300);
    throw new CampaignExit(`the copilot stand-in cannot start: ${detail}`);
  }
}

function runRunner(lane: Lane, target: string, queuePath: string, pathPrefix: string): [number, string] {
  let path = pathPrefix;
  if (pathPrefix === join(lane.dir, 'bin')) {
    if (process.env.PATH === undefined) throw new Error('PATH is not set');
    path = `${pathPrefix}:${process.env.PATH}`;
  }
  const [runner, ...args] = lane.cfg.runner;
  const command = lane.cfg.targetSettings
    ? ['run-target', target, join(lane.dir, 'state'), queuePath, lane.cfg.targetSettings]
    : ['run-queue', target, join(lane.dir, 'state'), queuePath];
  const result = spawnSync(runner, [...args, ...command], {
    cwd: lane.repo, env: { ...process.env, PATH: path }, encoding: 'utf8',
    timeout: 3_600_000, killSignal: 'SIGKILL', maxBuffer,
  });
  const code = exitStatus(result);
  return [code, (result.stdout + result.stderr).slice(-4000)];
}

export function newestEvidence(lane: Lane, since: number): string | null {
  const root = join(lane.dir, 'state', 'evidence');
  if (!existsSync(root)) return null;
  let newest: string | null = null;
  let latest = -Infinity;
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const modified = statSync(path).mtimeMs;
    if (modified >= since && modified > latest) {
      newest = path;
      latest = modified;
    }
  }
  return newest;
}

export function diagnose(code: number, output: string, evidence: string | null): Diagnosis {
  let accepted = false;
  const review = evidence && join(evidence, 'review.json');
  if (review && existsSync(review)) {
    const raw = readText(review);
    let verdict: unknown;
    try {
      verdict = JSON.parse(raw);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (isRecord(verdict) && Object.hasOwn(verdict, 'accept')) {
      accepted = verdict.accept === true;
      if (!accepted && typeof verdict.reason === 'string') {
        return ['review', `Independent reviewer rejected the candidate: ${verdict.reason}`];
      }
    }
    if (!accepted) return ['review', `Independent reviewer reply was not a valid verdict: ${raw.slice(0, 1500)}`];
  }
  const receipt = accepted ? 'health.json' : 'gate.json';
  const path = evidence && join(evidence, receipt);
  if (path && existsSync(path)) {
    const { results } = readJson(path) as Receipt;
    const failed: string[] = [];
    for (const result of results) {
      if (result.passed) continue;
      const text = Buffer.from(result.stdout, 'base64').toString('utf8') +
        Buffer.from(result.stderr, 'base64').toString('utf8');
      failed.push(`${result.kind} ${result.args.slice(0, 6).join(' ')} -> ${result.termination ?? 'None'} ` +
        `exit ${result.exitCode ?? 'None'}\n${text.slice(-3000)}`);
    }
    if (failed.length) return ['gate', `Sandboxed ${receipt.slice(0, -5)} failed:\n${failed.join('\n')}`];
  }
  return ['runner', `Runner stopped with exit ${code}:\n${output.slice(-2500)}`];
}

export function precheck(lane: Lane, language: string, candidate: Files): [Files, string | null] {
  const tool = languageSettings(lane, language).precheck;
  if (!tool) return [candidate, null];
  const root = mkdtempSync(join(tmpdir(), 'maxxing-precheck-'));
  try {
    const paths = new Set([...splitLines(git(lane, ['ls-files', tool.root])), ...candidate.keys()]);
    for (const path of paths) {
      const base = show(lane, path);
      const content = candidate.has(path) ? candidate.get(path) : base;
      if (content == null) continue;
      const destination = resolve(root, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, content);
    }
    const cwd = resolve(root, tool.root);
    const env = { ...process.env, ...tool.env };
    if (tool.format) {
      const [format, ...args] = tool.format;
      const formatted = spawnSync(format, [...args, ...Array.from(candidate.keys(), path => resolve(root, path))], {
        cwd, env, maxBuffer,
      });
      // A formatter that cannot start is an error. Its exit status is not, because the check decides.
      exitStatus(formatted);
      candidate = new Map(Array.from(candidate.keys(), path => [path, readText(resolve(root, path))]));
    }
    const [check, ...args] = tool.check;
    const result = spawnSync(check, args, {
      cwd, env, encoding: 'utf8', timeout: 300_000, killSignal: 'SIGKILL', maxBuffer,
    });
    if (exitStatus(result) === 0) return [candidate, null];
    const output = (result.stdout + result.stderr).replaceAll(`${root}/`, '');
    return [candidate, `Type check failed before the gate:\n${output.slice(-3000)}`];
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function queueFile(lane: Lane, goal: Goal, round: number): string {
  return join(lane.dir, 'goals', goal.id, `queue.${round}.json`);
}

export function attempt(
  lane: Lane, goal: Goal, target: string, head: string, candidate: Files, round: number,
): AttemptResult {
  const edits: { path: string; old: string | null; new: string | null }[] = [];
  for (const [path, content] of candidate) {
    const old = show(lane, path, head);
    if (old !== content) edits.push({ path, old, new: content });
  }
  if (!edits.length) return [null, 'driver', 'The candidate does not change any editable file.'];

  writeFileSync(join(lane.dir, 'bin', 'records', `${goal.id}.json`), JSON.stringify({
    contract: goal, base: head, proposal: { edits },
  }));
  const queuePath = queueFile(lane, goal, round);
  writeFileSync(queuePath, `${JSON.stringify({ ...lane.cfg.queue, goals: [goal] }, null, 2)}\n`);
  const started = Date.now() - 1000;
  lane.status.calls += 1;
  const [code, output] = runRunner(lane, target, queuePath, join(lane.dir, 'bin'));
  const tip = git(lane, ['rev-parse', 'refs/heads/main'], target);
  if (code === 0 && tip !== head) return [tip, null, null];
  return [null, ...diagnose(code, output, newestEvidence(lane, started))];
}

export function integrate(lane: Lane, goal: Goal, target: string, tip: string, round: number): void {
  const disabled = join(lane.dir, 'disabled');
  const marker = join(disabled, 'provider-called');
  rmSync(marker, { force: true });
  const [code, output] = runRunner(lane, target, queueFile(lane, goal, round), `${disabled}:/opt/homebrew/bin:/usr/bin:/bin`);
  if (code !== 0 || existsSync(marker) || git(lane, ['rev-parse', 'refs/heads/main'], target) !== tip) {
    throw new CampaignExit(`offline replay of ${goal.id} failed (exit ${code}): ${output.slice(-800)}`);
  }
  git(lane, ['fetch', '-q', target, 'refs/heads/main']);
  git(lane, ['merge', '-q', '--ff-only', 'FETCH_HEAD']);
  lane.log(`  replayed offline and fast-forwarded local main to ${tip.slice(0, 7)}`);
}
