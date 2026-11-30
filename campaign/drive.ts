import { deepStrictEqual } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CampaignExit, git, nodePath, openLane, readJson, readText, show } from './lane.ts';
import type { Brief, Files, Goal, Lane } from './lane.ts';
import { builderPrompt, draftPrompt } from './prompts.ts';
import { askClaude, askCopilot } from './provider.ts';
import { applyReply, masked, maskedReply } from './reply.ts';
import { attempt, checkProviders, diagnose, ensureProviders, ensureTarget, integrate, precheck, withLandingLock } from './runner.ts';
import type { DiagnosticKind } from './runner.ts';

// The reviewer reads a diff, so an edit to a large existing file costs only its changed lines.
// Count the bytes of lines added or removed, matched as a multiset; a new file counts in full.
function changedBytes(before: string | null, after: string): number {
  if (before === null) return Buffer.byteLength(after);
  const remaining = new Map<string, number>();
  for (const line of before.split('\n')) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  let bytes = 0;
  for (const line of after.split('\n')) {
    const left = remaining.get(line) ?? 0;
    if (left > 0) remaining.set(line, left - 1);
    else bytes += Buffer.byteLength(line) + 1;
  }
  for (const [line, left] of remaining) bytes += left * (Buffer.byteLength(line) + 1);
  return bytes;
}

function landedGoals(lane: Lane): Set<string> {
  return new Set(git(lane, ['log', '--format=%(trailers:key=Goal-Id,valueonly)']).match(/\S+/g) ?? []);
}

function drive(brief: Brief, lane: Lane): boolean {
  const { cfg, status } = lane;
  const record = status.goals[brief.id] ??= { rounds: 0, state: 'ready' };
  const landed = landedGoals(lane);
  if (landed.has(brief.id)) {
    record.state = 'landed';
    return true;
  }
  if (record.state === 'parked') {
    lane.log(`goal ${brief.id}: parked earlier, skipping`);
    return false;
  }
  const missing = (brief.dependsOn ?? []).filter(id => !landed.has(id));
  if (missing.length) {
    record.state = 'waiting';
    lane.save();
    lane.log(`goal ${brief.id}: waiting on ${missing.join(', ')}`);
    return false;
  }
  record.state = 'ready';
  const directory = join(lane.dir, 'goals', brief.id);
  mkdirSync(directory, { recursive: true });
  const bodyPath = join(directory, 'body.txt');
  let body = brief.body;
  if (existsSync(bodyPath)) {
    body = readText(bodyPath);
  } else if (body === undefined) {
    // A port of a large reference needs more rounds than a goal gets, so split it before spending any.
    const limit = cfg.maxReferenceLines ?? 600;
    const lines = (brief.references ?? []).reduce((sum, path) => sum + readText(resolve(lane.repo, path)).split('\n').length, 0);
    if (lines > limit) {
      record.state = 'parked';
      lane.save();
      lane.log(`goal ${brief.id}: its references total ${lines} lines, over ${limit}; split it into smaller goals`);
      return false;
    }
    const draft = askCopilot(lane, draftPrompt(lane, brief), 'contract draft');
    if (!draft || draft.includes(masked)) {
      lane.log(`goal ${brief.id}: could not draft a contract body${draft ? ': the provider masked part of it' : ''}`);
      return false;
    }
    body = draft.trim();
    writeFileSync(bodyPath, body);
    lane.log(`goal ${brief.id}: drafted a ${body.length}-character contract body`);
  }

  const goal: Goal = {
    id: brief.id, ambitionId: brief.ambitionId, title: brief.title, language: brief.language, body,
    editableFiles: brief.editableFiles, contextFiles: brief.contextFiles, checks: brief.checks,
  };
  // A target repository's goals carry no language member; its settings decide what may change.
  if (cfg.targetSettings) Reflect.deleteProperty(goal, 'language');
  const [, head] = ensureTarget(lane);
  const baseFiles: Files = new Map([...goal.editableFiles, ...goal.contextFiles].map(path => [path, show(lane, path, head)]));
  const candidateDir = join(directory, 'candidate');
  let candidate: Files = new Map();
  for (const path of goal.editableFiles) {
    const saved = resolve(candidateDir, path);
    if (existsSync(saved)) candidate.set(path, readText(saved));
  }
  const diagnosticPath = join(directory, 'diagnostic.txt');
  let diagnostic = existsSync(diagnosticPath) ? readText(diagnosticPath) : null;
  let kind: DiagnosticKind | null = diagnostic ? 'review' : null;
  lane.log(`goal ${goal.id}: starting at round ${record.rounds + 1}${candidate.size ? ' with a saved candidate' : ''}`);

  while (record.rounds < cfg.maxRounds) {
    const round = ++record.rounds;
    lane.save();
    if (!candidate.size || diagnostic) {
      const prompt = builderPrompt(lane, goal, brief, baseFiles, candidate, diagnostic, kind);
      const escalate = cfg.escalate && round > cfg.escalate.afterRound && diagnostic !== null;
      const reply = (escalate ? askClaude(lane, prompt, `round ${round} builder`) : null) ??
        askCopilot(lane, prompt, `round ${round} builder`);
      if (reply === null) continue;
      writeFileSync(join(directory, `reply.${round}.txt`), reply);
      const applied = applyReply(goal, reply, candidate, baseFiles);
      candidate = applied.candidate;
      if (applied.problem) {
        diagnostic = applied.problem;
        kind = 'driver';
        lane.log(`  round ${round}: ${applied.problem.slice(0, 160)}`);
        continue;
      }
      if (applied.body && applied.body !== goal.body) {
        writeFileSync(join(directory, `body.${round}.before.txt`), goal.body);
        goal.body = applied.body;
        writeFileSync(bodyPath, goal.body);
        lane.log(`  round ${round}: builder amended the contract body (saved for review)`);
      }
    }

    let problem: string | null;
    [candidate, problem] = precheck(lane, goal.language ?? 'target', candidate);
    for (const [path, content] of candidate) {
      if (content === null) throw new TypeError(`Candidate has no content for ${path}`);
      const saved = resolve(candidateDir, path);
      mkdirSync(dirname(saved), { recursive: true });
      writeFileSync(saved, content);
    }
    if (problem) {
      diagnostic = problem;
      kind = 'gate';
      writeFileSync(diagnosticPath, diagnostic);
      lane.log(`  round ${round}: type check failed`);
      continue;
    }

    // Size is the driver's concern, not the contract's: a reviewer enforces any limit a contract states.
    const lineLimit = cfg.maxNewFileLines ?? 450;
    const long = [...candidate].flatMap(([path, content]) => {
      const lines = content === null || baseFiles.get(path) != null ? 0 : content.split('\n').length - 1;
      return lines > lineLimit ? [`${path} has ${lines} lines`] : [];
    });
    if (long.length) {
      diagnostic = `A new file may have at most ${lineLimit} lines: ${long.join(', ')}. Move part of it into another editable file ` +
        `(${goal.editableFiles.join(', ')}), for example the fixture into its own file, and keep each file compact.`;
      kind = 'driver';
      writeFileSync(diagnosticPath, diagnostic);
      lane.log(`  round ${round}: ${long.join(', ')}, over the ${lineLimit}-line limit for a new file`);
      continue;
    }

    let size = 0;
    for (const [path, content] of candidate) {
      if (content !== null && content !== baseFiles.get(path)) size += changedBytes(baseFiles.get(path) ?? null, content);
    }
    const limit = cfg.maxCandidateBytes ?? 48000;
    if (size > limit) {
      diagnostic = `The candidate is too large for independent review. Its changed files total ${size} bytes and the reviewer accepts about ${limit}. ` +
        `Remove at least ${size - limit} bytes while keeping every stated requirement: shorten the fixture with table-driven cases and shared ` +
        'helpers, drop comments that restate code, and do not repeat coverage that other fixtures already provide.';
      kind = 'driver';
      writeFileSync(diagnosticPath, diagnostic);
      lane.log(`  round ${round}: candidate is ${size} bytes, over the ${limit}-byte review limit`);
      continue;
    }

    const result = withLandingLock(lane, () => {
      // Another lane may have moved main since this goal started.
      const [target, head] = ensureTarget(lane);
      checkProviders(lane);
      let result = attempt(lane, goal, target, head, candidate, round);
      // A failed provider call says nothing about the candidate, so it is not the builder's to repair.
      const providerFailed = () => result[0] === null && result[2].includes('Native inference');
      for (let retry = 0; providerFailed() && retry < 2; retry++) {
        lane.log(`  round ${round}: the runner's provider call failed; retrying the same candidate`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
        checkProviders(lane);
        result = attempt(lane, goal, target, head, candidate, round);
      }
      if (providerFailed()) {
        record.rounds -= 1;
        lane.save();
        throw new CampaignExit(`the runner's provider call failed three times for ${goal.id}; the round was not charged`);
      }
      if (result[0] !== null) integrate(lane, goal, target, result[0], round);
      return result;
    });
    if (result[0] !== null) {
      const tip = result[0];
      lane.log(`  round ${round}: LANDED ${tip.slice(0, 7)}`);
      record.state = 'landed';
      record.commit = tip;
      writeFileSync(join(directory, 'goal.json'), `${JSON.stringify(goal, null, 2)}\n`);
      rmSync(diagnosticPath, { force: true });
      lane.save();
      return true;
    }
    [, kind, diagnostic] = result;
    writeFileSync(diagnosticPath, diagnostic);
    lane.log(`  round ${round}: ${kind} rejected: ${diagnostic.slice(0, 300).replaceAll('\n', ' ')}`);
  }
  record.state = 'parked';
  lane.save();
  lane.log(`goal ${goal.id}: PARKED after ${record.rounds} rounds`);
  return false;
}

function selfcheck(): number {
  const goal: Goal = {
    id: 'check', ambitionId: 'check', title: 'Check', language: 'TypeScript',
    body: 'Check', editableFiles: ['a.ts', 'b.ts'], contextFiles: [], checks: [],
  };
  const candidate: Files = new Map([['a.ts', 'candidate\n']]);
  const base: Files = new Map([['a.ts', 'base\n'], ['b.ts', 'base\n']]);
  const edit = (path: string, old: string, replacement: string) =>
    `@@@ EDIT ${path} @@@\n<<<<<<< OLD\n${old}\n=======\n${replacement}\n>>>>>>> NEW\n@@@ END @@@`;
  const cases: [string, string, Files, string | null, string | null][] = [
    ['whole file', '@@@ FILE a.ts @@@\nwhole\n@@@ END @@@', new Map([['a.ts', 'whole\n']]), null, null],
    ['candidate edit', edit('a.ts', 'candidate', '$&'), new Map([['a.ts', '$&\n']]), null, null],
    ['base edit', edit('b.ts', 'base', 'edited'), new Map([...candidate, ['b.ts', 'edited\n']]), null, null],
    ['unmatched edit', edit('a.ts', 'base', 'edited'), candidate, null,
      'EDIT block for a.ts did not match exactly once. OLD began: "base\\n"'],
    ['outside editableFiles', '@@@ FILE other.ts @@@\nwhole\n@@@ END @@@', candidate, null,
      'FILE block for a path outside editableFiles: other.ts'],
    ['body block', '@@@ BODY @@@\n  changed  \n@@@ END @@@', candidate, 'changed', null],
    ['no blocks', 'plain text', candidate, null, 'The reply contained no FILE, EDIT or BODY block in the required format.'],
    ['masked file', `@@@ FILE a.ts @@@\n"${masked}"\n@@@ END @@@`, candidate, null, maskedReply],
    ['masked body', `@@@ BODY @@@\nset ${masked} first\n@@@ END @@@`, candidate, null, maskedReply],
  ];
  let name = 'applyReply';
  try {
    for (const [label, reply, expected, body, problem] of cases) {
      name = label;
      deepStrictEqual(applyReply(goal, reply, candidate, base), { candidate: expected, body, problem });
      deepStrictEqual(candidate, new Map([['a.ts', 'candidate\n']]));
    }

    name = 'create evidence directory';
    const root = mkdtempSync(join(tmpdir(), 'maxxing-selfcheck-'));
    try {
      const receipt = JSON.stringify({ results: [{
        passed: false, kind: 'command', args: ['fixture', 'a', 'b', 'c', 'd', 'e', 'omit'],
        termination: 'exited', exitCode: 2,
        stdout: Buffer.from('out\n').toString('base64'), stderr: Buffer.from('err\n').toString('base64'),
      }] });
      const failure = 'command fixture a b c d e -> exited exit 2\nout\nerr\n';
      const evidenceCases: [string, Record<string, string>, [DiagnosticKind, string]][] = [
        ['review rejection', { 'review.json': JSON.stringify({ accept: false, reason: 'wrong output' }) },
          ['review', 'Independent reviewer rejected the candidate: wrong output']],
        ['invalid verdict', { 'review.json': '{"reason":"missing accept"}' },
          ['review', 'Independent reviewer reply was not a valid verdict: {"reason":"missing accept"}']],
        ['failed gate', { 'gate.json': receipt }, ['gate', `Sandboxed gate failed:\n${failure}`]],
        ['accepted review with failed health', { 'review.json': JSON.stringify({ accept: true }), 'health.json': receipt },
          ['gate', `Sandboxed health failed:\n${failure}`]],
      ];
      for (const [label, files, expected] of evidenceCases) {
        name = label;
        const evidence = join(root, label);
        mkdirSync(evidence);
        for (const [file, text] of Object.entries(files)) writeFileSync(join(evidence, file), text);
        deepStrictEqual(diagnose(7, 'runner output', evidence), expected);
      }
      name = 'no evidence';
      deepStrictEqual(diagnose(7, 'runner output', null), ['runner', 'Runner stopped with exit 7:\nrunner output']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  } catch (error) {
    console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  console.log('selfcheck passed');
  return 0;
}

// Start the driver in its own session so it outlives the terminal or agent that launched it.
function detach(directory: string): number {
  const lane = realpathSync(directory);
  const output = join(lane, 'driver.out');
  const log = openSync(output, 'a');
  const child = spawn(nodePath(), [...process.execArgv, fileURLToPath(import.meta.url), lane], {
    detached: true, stdio: ['ignore', log, log],
  });
  child.unref();
  console.log(`driver started in the background as process ${child.pid}; its output goes to ${output}`);
  return 0;
}

function main(directory: string | undefined, option: string | undefined): number {
  if (directory === undefined || (option !== undefined && option !== '--detach')) {
    console.error('Usage: node campaign/drive.ts LANE_DIRECTORY [--detach] | selfcheck');
    return 2;
  }
  if (directory === 'selfcheck') return selfcheck();
  if (option === '--detach') return detach(directory);
  const lane = openLane(directory);
  const backlog = readJson(join(lane.dir, 'backlog.json')) as Brief[];
  // The dashboard reads this file to tell a running lane from an idle one.
  const pidPath = join(lane.dir, 'driver.pid');
  writeFileSync(pidPath, `${process.pid}\n`);
  try {
    ensureProviders(lane);
    // A goal that parks or waits on another must not stop unrelated goals.
    let unfinished = 0;
    for (const brief of backlog) {
      if (!drive(brief, lane)) unfinished += 1;
    }
    lane.log(unfinished ? `${unfinished} goals are not landed` : 'backlog complete');
    return unfinished ? 1 : 0;
  } finally {
    rmSync(pidPath, { force: true });
  }
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv[2], process.argv[3]);
  } catch (error) {
    if (!(error instanceof CampaignExit)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
