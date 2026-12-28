import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitEnvironment, gitExecutable, landedGoalIds, parseLandingLog, readLandings } from './native_landings.ts';
import type { Landing, LandingHistory } from './native_landings.ts';
import { formatEventLine } from './native_operator_cli.ts';
import { appendEvent, stateFiles, writeJsonAtomic } from './native_operator_state.ts';
import type { EventInput, EventRecord } from './native_operator_state.ts';
import {
  buildOperatorStatus, followEvents, formatOperatorStatus, formatOperatorStatusJson, legacyContractHash, loadStatusGoals, readEvents,
} from './native_status.ts';
import { buildStory, detectStagnation, failureSignature, formatStory, formatStoryMarkdown, loadStory, writeStory } from './native_story.ts';
import { targetTrailers } from './native_target_queue.ts';
import { runLoop } from './native_loop.ts';
import { formatDoctor, formatDoctorJson, runDoctor } from './native_doctor.ts';
import { formatGuardrails, formatGuardrailsJson, runGuardrails } from './native_guardrails.ts';
import type { DoctorProbes } from './native_doctor.ts';
import { failureSignature as telemetrySignature } from './native_failures.ts';
import { findImprovementProposals, formatImprovements, formatImprovementsJson } from './native_improvements.ts';
import { buildTelemetry, formatTelemetry, formatTelemetryJson } from './native_telemetry.ts';

const sha = (char: string): string => char.repeat(40);
const dead = (): boolean => false;
const alive = (): boolean => true;

function git(cwd: string, args: readonly string[], date = '2026-01-01T00:00:00Z'): string {
  return execFileSync(gitExecutable, ['-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...gitEnvironment(), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
}

function goalFile(directory: string, id: string, fields: string, body = 'Do the thing.'): void {
  writeFileSync(join(directory, `${id}.md`), `---\nid: ${id}\ntitle: ${id} title\n${fields}---\n${body}\n`);
}

function checkLogParsing(): void {
  const record = (commit: string, time: number, subject: string, trailers: string, numstat = ''): string =>
    `\x1e${commit}\x1f${time}\x1f${subject}\x1f${trailers}\x1f\n${numstat}`;
  const output = [
    record(sha('d'), 400, 'Roll back goal two', `Rollback-Of: ${sha('b')}\n`),
    record(sha('c'), 300, 'Apply three', `Goal-Id: three\nContract-Hash: ${'1'.repeat(64)}\nAttempt-Id: a-3\n`, '3\t1\tsrc/a.ts\n-\t-\timage.png\n'),
    record(sha('b'), 200, 'Apply two', 'Goal-Id: two\n', '1\t0\tsrc/b.ts\n'),
    record(sha('a'), 100, 'Unrelated commit', ''),
  ].join('');
  const parsed = parseLandingLog(output);
  assert.deepEqual(parsed.landings.map(landing => landing.goalId), ['three'], 'rolled-back landings are excluded');
  assert.deepEqual(parsed.rolledBack, [sha('b')]);
  assert.equal(parsed.scanned, 4);
  assert.deepEqual(parsed.landings[0].files, [{ path: 'src/a.ts', added: 3, deleted: 1 }, { path: 'image.png', added: 0, deleted: 0 }]);
  assert.equal(parsed.landings[0].attemptId, 'a-3');

  const broken = readLandings('/unused', { git: () => { throw new Error('fatal: not a git repository\nmore'); } });
  assert.equal(broken.error, 'git: fatal: not a git repository');
  assert.deepEqual(broken.landings, []);
  assert.match(readLandings('/definitely/missing/path').error ?? '', /not a directory/);
  assert.throws(() => readLandings('/unused', { ref: 'main..evil', git: () => '' }), /Invalid Git ref/);
}

function checkLandedMatching(): void {
  const landing = (goalId: string, contractHash?: string): Landing => ({ commit: sha('e'), time: 1, subject: '', goalId, files: [], ...(contractHash ? { contractHash } : {}) });
  const landings = [landing('edited', 'a'.repeat(64)), landing('legacy'), landing('plain')];
  const landed = landedGoalIds(landings, [
    { id: 'edited', contractHashes: ['b'.repeat(64)] },
    { id: 'legacy', contractHashes: ['c'.repeat(64)] },
    { id: 'plain', contractHashes: [] },
    { id: 'never', contractHashes: [] },
  ]);
  assert.deepEqual([...landed].sort(), ['legacy', 'plain'], 'an edited contract is runnable again; hashless landings match by id');

  const goal = { id: 'json-goal', ambitionId: 'hill-a', title: 'T', body: 'B', editableFiles: ['a.ts'], contextFiles: [], checks: [{ args: ['true'], expectedOutput: '' }] };
  assert.equal(legacyContractHash(goal), targetTrailers(goal)['Contract-Hash'], 'legacy hash matches the target engine');
}

function checkFreshState(root: string): void {
  const stateDir = join(root, 'fresh-state');
  mkdirSync(stateDir);
  const status = buildOperatorStatus({ target: join(root, 'no-repo'), stateDir, goalsSource: join(root, 'no-goals'), now: new Date('2026-01-01T00:00:00Z') });
  assert.equal(status.landed.count, 0);
  assert.equal(status.landed.firstTryRate, null);
  assert.equal(status.goals.total, 0);
  assert.equal(status.needsYou.length, 0);
  assert.ok(status.warnings.some(warning => warning.includes('not a directory')));
  assert.ok(status.warnings.some(warning => warning.includes('goals source not found')));
  assert.match(formatOperatorStatus(status), /^Landed 0\. Running 0, ready 0, blocked 0, parked 0, needs you 0\./);
  const missing = buildOperatorStatus({ target: root, stateDir: join(root, 'missing-state'), landings: { landings: [], rolledBack: [], truncated: false } });
  assert.equal(missing.engine.paused, false, 'a missing state directory reads as empty');
}

function checkInferenceUsage(root: string): void {
  const stateDir = join(root, 'usage-state');
  mkdirSync(stateDir);
  const now = new Date('2026-01-01T00:00:00Z');
  const build = () => buildOperatorStatus({ target: root, stateDir, now, landings: { landings: [], rolledBack: [], truncated: false } });
  assert.deepEqual(build().inferenceUsage, { calls: 0, knownTokenCalls: 0, unknownTokenCalls: 0, fallbacks: 0, malformed: 0,
    tokens: { input: 0, cachedInput: 0, output: 0, reasoning: 0 } });
  const row = (inference: unknown, kind = 'inference.usage') =>
    JSON.stringify({ version: 1, ts: now.toISOString(), kind, summary: 'Inference call', inference }) + '\n';
  const usage = (inputTokens: unknown, cachedInputTokens: unknown, outputTokens: unknown, reasoningTokens?: unknown) =>
    ({ inputTokens, cachedInputTokens, outputTokens, ...(reasoningTokens === undefined ? {} : { reasoningTokens }) });
  appendFileSync(join(stateDir, stateFiles.events), [
    row({ provider: 'codex', model: 'sol', latencyMs: 10, usage: usage(100, 20, 30, 12) }),
    row({ provider: 'claude', model: 'opus', latencyMs: 12, usage: usage(null, null, 7),
      fallback: { fromProvider: 'codex', fromModel: 'sol', toProvider: 'claude', toModel: 'opus', reason: 'quota' } }),
    row({ provider: 'codex', model: 'sol', latencyMs: 1, usage: usage(-5, 0, 0) }),
    row({ provider: 'codex', model: 'sol', latencyMs: 1, usage: usage('9', 0, 0) }),
    row({ provider: 'codex', model: 'sol', latencyMs: 'slow', usage: usage(1, 1, 1) }),
    row(undefined),
    row(null),
    row('garbage'),
    row({ provider: 'codex', model: 'sol', latencyMs: 1, usage: usage(1, 1, 1) }, 'check.finished'),
    '{"version":1,"kind":"inference.usage"\n',
    row({ provider: 'codex', model: 'sol', latencyMs: 1, usage: usage(1, 1, 1, -1) }),
    row({ provider: 'codex', model: 'sol', latencyMs: 5, usage: usage(1, 2, 3, null) }),
  ].join(''));
  const status = build();
  assert.deepEqual(status.inferenceUsage, { calls: 3, knownTokenCalls: 2, unknownTokenCalls: 1, fallbacks: 1, malformed: 7,
    tokens: { input: 101, cachedInput: 22, output: 40, reasoning: 12 } });
  assert.deepEqual(JSON.parse(formatOperatorStatusJson(status)).inferenceUsage, status.inferenceUsage);
}

function checkScenario(root: string): void {
  const repo = join(root, 'repo');
  const goals = join(repo, 'maxxing', 'goals');
  const stateDir = join(root, 'state');
  mkdirSync(goals, { recursive: true });
  mkdirSync(stateDir);
  const contract = 'paths: [src/a.ts]\nchecks: ["true"]\n';
  goalFile(goals, 'done-goal', `priority: 5\nhill: Speed\n${contract}`);
  goalFile(goals, 'waits-on-ready', `dependsOn: [ready-goal]\nhill: Speed\n${contract}`);
  goalFile(goals, 'ready-goal', `priority: 3\n${contract}`);
  goalFile(goals, 'parked-goal', `maxAttempts: 2\n${contract}`);
  goalFile(goals, 'retried-goal', contract);
  goalFile(goals, 'escalated-goal', contract);
  goalFile(goals, 'review-goal', `approval: human\n${contract}`);
  goalFile(goals, 'dismissed-goal', contract);
  goalFile(goals, 'running-goal', contract);
  writeFileSync(join(goals, 'broken.md'), '---\nid: broken\nunknown: 1\n---\n# Broken\n');

  const loaded = loadStatusGoals(goals);
  assert.equal(loaded.invalid.length, 1);
  const done = loaded.goals.find(goal => goal.id === 'done-goal');
  assert.equal(done?.contractHashes.length, 1, 'Markdown matches only its semantic contract');

  git(root, ['init', '--quiet', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), 'fixture\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '--quiet', '-m', 'Initial commit']);
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  git(repo, ['add', 'src/a.ts']);
  git(repo, ['commit', '--quiet', '-m', `Apply target goal done-goal\n\nGoal-Id: done-goal\nContract-Hash: ${done?.contractHashes[0]}\nAttempt-Id: att-1\nAmbition-Id: speed`], '2026-01-02T00:00:00Z');
  const landedCommit = git(repo, ['rev-parse', 'HEAD']).trim();

  const history = readLandings(repo);
  assert.equal(history.error, undefined);
  assert.equal(history.branch, 'main');
  assert.equal(history.tip, landedCommit);
  assert.deepEqual(history.landings.map(landing => [landing.goalId, landing.time]), [['done-goal', Date.parse('2026-01-02T00:00:00Z') / 1000]]);
  assert.deepEqual(history.landings[0].files, [{ path: 'src/a.ts', added: 1, deleted: 0 }]);

  appendEvent(stateDir, { kind: 'goal.landed', goalId: 'done-goal', commit: landedCommit, firstTry: true, summary: 'Landed' });
  appendEvent(stateDir, { kind: 'approval.requested', goalId: 'review-goal', attemptId: 'att-9', commit: sha('f'), summary: 'Ready for review' });
  appendEvent(stateDir, { kind: 'goal.escalated', goalId: 'escalated-goal', summary: 'Checks need network access' });
  writeFileSync(join(stateDir, stateFiles.failures), JSON.stringify({ 'parked-goal': { count: 2, reason: 'check failed\ntrace' }, 'retried-goal': { count: 3, reason: 'x' } }));
  writeFileSync(join(stateDir, stateFiles.proposals), JSON.stringify([{ id: 'planner-idea', title: 'New idea', reason: 'needs-human' }]));
  for (const [directory, id] of [[stateFiles.retryRequests, 'retried-goal'], [stateFiles.dismissed, 'dismissed-goal'], [stateFiles.escalations, 'escalated-goal']]) {
    mkdirSync(join(stateDir, directory), { recursive: true });
    writeFileSync(join(stateDir, directory, `${id}.json`), JSON.stringify(directory === stateFiles.retryRequests ? { goalId: id, requestedAt: '2026-01-02T00:00:00Z', resetBudget: true } : { goalId: id }));
  }
  writeFileSync(join(stateDir, stateFiles.paused), JSON.stringify({ pausedAt: '2026-01-02T00:00:00Z', reason: 'holiday' }));
  writeFileSync(join(stateDir, stateFiles.providerHealth), JSON.stringify({ providers: {
    alpha: { status: 'ok', consecutiveFailures: 0, backoffUntil: '', lastCategory: '', updatedAt: '' },
    beta: { status: 'down', consecutiveFailures: 4, backoffUntil: '2026-01-03T01:00:00Z', lastCategory: 'rate-limit', updatedAt: '' },
  } }));
  const attempt = { version: 1, pid: 424242, goalId: 'running-goal', contractHash: '0'.repeat(64), attemptId: 'att-5', attemptNumber: 2,
    strategy: 'direct', phase: 'checks', provider: 'alpha', model: 'm1', startedAt: '2026-01-03T00:00:00Z', updatedAt: '2026-01-03T00:05:00Z', baseCommit: landedCommit };
  writeFileSync(join(stateDir, stateFiles.activeAttempt), JSON.stringify(attempt));

  const now = new Date('2026-01-03T00:10:00Z');
  const running = buildOperatorStatus({ target: repo, stateDir, goalsSource: goals, now, isAlive: alive });
  assert.equal(running.active?.state, 'running');
  assert.deepEqual(running.goalStates, {
    'dismissed-goal': 'dismissed', 'done-goal': 'landed', 'escalated-goal': 'escalated', 'parked-goal': 'parked', 'ready-goal': 'ready',
    'retried-goal': 'ready', 'review-goal': 'awaiting-approval', 'running-goal': 'running', 'waits-on-ready': 'blocked',
  });
  assert.deepEqual(running.landed, { count: 1, firstTry: 1, firstTryRate: 100 });
  assert.equal(running.goals.needsHuman, 3);
  assert.equal(running.goals.invalid, 1);
  assert.equal(running.engine.paused, true);
  assert.equal(running.providers.find(provider => provider.name === 'beta')?.backingOff, true);
  assert.deepEqual(running.needsYou.map(item => item.kind), ['approval', 'escalated', 'needs-human', 'parked', 'invalid-goal']);
  assert.equal(running.needsYouOverflow, 1, 'the paused reminder overflows the cap of five');
  assert.equal(running.needsYou[0].command, `maxxing approve STATE review-goal --attempt att-9 --commit ${sha('f')}`);
  assert.equal(running.needsYou[3].summary, 'parked-goal parked: check failed');

  const stale = buildOperatorStatus({ target: repo, stateDir, goalsSource: goals, now, isAlive: dead, needsYouLimit: 20 });
  assert.equal(stale.active?.state, 'stale');
  assert.equal(stale.goalStates['running-goal'], 'ready', 'a dead engine does not hold its goal');
  assert.deepEqual(stale.needsYou.slice(-2).map(item => item.kind), ['stale-attempt', 'paused']);
  assert.equal(stale.needsYouOverflow, 0);

  const text = formatOperatorStatus(running);
  assert.match(text, /^Landed 1 \(100% first-try\)\. Running 1, ready 2, blocked 1, parked 1, needs you 6\./);
  assert.match(text, /Engine: paused \(holiday\)/);
  assert.match(text, /Attempt: running-goal #2 running \(checks, direct, alpha\/m1\)/);
  assert.match(text, /Provider: beta down until 2026-01-03T01:00:00Z \(rate-limit\)/);
  assert.match(text, /\.\.\.and 1 more\./);
  assert.deepEqual(JSON.parse(formatOperatorStatusJson(running)), JSON.parse(JSON.stringify(running)));

  writeFileSync(join(stateDir, stateFiles.activeAttempt), '{bad json');
  const damaged = buildOperatorStatus({ target: repo, stateDir, goalsSource: goals, now, isAlive: alive });
  assert.equal(damaged.active, undefined);
  assert.ok(damaged.warnings.some(warning => warning.startsWith('active-attempt.json')));

  const manifest = join(root, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ goals: [{ id: 'done-goal', ambitionId: 'speed', title: 'T', body: 'B', editableFiles: ['src/a.ts'], contextFiles: [], checks: [] }, { title: 'no id' }] }));
  const fromManifest = loadStatusGoals(manifest);
  assert.deepEqual(fromManifest.goals.map(goal => goal.id), ['done-goal']);
  assert.equal(fromManifest.invalid.length, 1);
}

async function checkFollow(root: string): Promise<void> {
  const stateDir = join(root, 'follow');
  mkdirSync(stateDir);
  appendEvent(stateDir, { kind: 'goal.landed', summary: 'before follow' });
  const seen: string[] = [];
  const controller = new AbortController();
  const done = followEvents(stateDir, { kind: ['goal.landed', 'goal.escalated'], intervalMs: 10, signal: controller.signal, onEvent: event => seen.push(event.summary) });
  const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (count: number): Promise<void> => {
    for (let i = 0; i < 200 && seen.length < count; i++) await wait(10);
  };
  appendEvent(stateDir, { kind: 'goal.landed', summary: 'one' });
  appendEvent(stateDir, { kind: 'attempt.failed', summary: 'filtered' });
  const path = join(stateDir, stateFiles.events);
  appendFileSync(path, '{"version":1,"ts":"2026-01-01T00:00:00Z","kind":"goal.escalated","summ');
  await until(1);
  await wait(30);
  assert.deepEqual(seen, ['one'], 'partial lines wait for their newline');
  appendFileSync(path, 'ary":"two"}\n');
  await until(2);
  truncateSync(path, 0);
  await wait(30);
  appendEvent(stateDir, { kind: 'goal.landed', summary: 'after truncate' });
  await until(3);
  controller.abort();
  await done;
  assert.deepEqual(seen, ['one', 'two', 'after truncate']);
  assert.deepEqual(readEvents(stateDir, { kind: 'goal.landed', limit: 1 }).map(event => event.summary), ['after truncate']);
}

function checkStory(root: string): void {
  const landing = (index: number, files: Landing['files']): Landing => ({
    commit: String(index).repeat(40).slice(0, 40).replace(/[^0-9a-f]/g, 'a'), time: 1_767_225_600 + index * 86_400, subject: `Apply goal ${index}`,
    goalId: `goal-${index}`, files,
  });
  const churn = [{ path: 'src/core.ts', added: 10, deleted: 10 }];
  const landings = [6, 5, 4, 3, 2, 1].map(index => landing(index, index === 1 ? [{ path: 'README.md', added: 4, deleted: 0 }] : churn));
  const history: LandingHistory = { branch: 'main', tip: landings[0].commit, landings, rolledBack: [sha('9')], truncated: false };
  const events: EventRecord[] = [
    { version: 1, ts: '2026-01-07T00:00:00Z', kind: 'goal.landed', commit: landings[0].commit, firstTry: false, summary: 'x' },
    { version: 1, ts: '2026-01-06T00:00:00Z', kind: 'goal.landed', commit: landings[1].commit, firstTry: true, summary: 'x' },
    ...Array.from({ length: 10 }, (_, index): EventRecord => ({ version: 1, ts: `2026-01-0${3 + (index % 4)}T00:00:00Z`, kind: 'attempt.failed',
      goalId: `goal-${index % 2}`, category: index < 7 ? 'check-failed' : 'timeout', summary: `Check failed at ${sha('c')} after ${index}s` })),
  ];
  const goals = loadStatusGoals(join(root, 'repo', 'maxxing', 'goals'));
  const first = buildStory({ history, events, goals });
  const second = buildStory({ history, events, goals });
  assert.deepEqual(first, second);
  assert.equal(formatStoryMarkdown(first), formatStoryMarkdown(second), 'the same inputs produce the same story');
  assert.deepEqual(first.totals, { landings: 6, firstTry: 1, firstTryRate: 50, failedAttempts: 10, rolledBack: 1 });
  assert.deepEqual(first.velocity, { last7Days: 6, last30Days: 6, perWeek: null });
  assert.deepEqual(first.failures.categories, [{ name: 'check-failed', count: 7 }, { name: 'timeout', count: 3 }]);
  assert.deepEqual(first.failures.signatures[0], { signature: 'check failed at <sha> after #s', count: 10, goalIds: ['goal-0', 'goal-1'] });
  assert.equal(failureSignature('Run 12 failed at ABCDEF1234'), 'run # failed at <sha>');
  assert.equal(first.stagnation.stagnant, true);
  assert.deepEqual(first.stagnation.signals, [
    'last 5 landings all touched src/core.ts',
    'last 5 landings changed 100 lines with net 0',
    '10 failed attempts during the last 5 landings',
  ]);
  assert.ok(first.hills.some(hill => hill.hill === 'Speed' && hill.total === 2));
  assert.equal(detectStagnation(landings.slice(0, 4), events).stagnant, false, 'fewer than five landings is never stagnant');
  const healthy = [1, 2, 3, 4, 5].map(index => landing(index, [{ path: `src/f${index}.ts`, added: 20, deleted: 1 }]));
  assert.deepEqual(detectStagnation(healthy, []), { stagnant: false, signals: [] });

  const markdown = formatStory(first, 'md');
  assert.match(markdown, /^# Development story\n\n`main` at `6666666666/);
  assert.match(markdown, /## Stagnation\n\n- last 5 landings all touched src\/core\.ts/);
  assert.deepEqual(JSON.parse(formatStory(first, 'json')), JSON.parse(JSON.stringify(first)));
  assert.throws(() => formatStory(first, 'html' as 'md'), /Unknown story format/);
  const empty = buildStory({ history: { landings: [], rolledBack: [], truncated: false }, events: [] });
  assert.match(formatStoryMarkdown(empty), /No Git history\. 0 landings, 0 failed attempts, 0 rolled back\./);

  const out = join(root, 'story.md');
  writeStory(out, markdown);
  writeStory(out, markdown);
  assert.throws(() => writeStory(join(root, 'missing', 'story.md'), markdown), /does not exist/);
  assert.throws(() => writeStory(root, markdown), /non-regular/);
}

function checkGoalTiming(root: string): void {
  const stateDir = join(root, 'timing');
  mkdirSync(stateDir);
  const legacy = { id: 'legacy', ambitionId: 'hill', title: 'Legacy', body: 'Original', editableFiles: ['a.ts'], contextFiles: [], checks: [] };
  const hash = legacyContractHash(legacy);
  writeJsonAtomic(join(stateDir, 'admitted.json'), [legacy, { ...legacy, id: 'waiting' }]);
  const stamp = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
  const journal = (ms: number, event: Omit<EventInput, 'summary'>) =>
    appendEvent(stateDir, { contractHash: hash, ...event, summary: event.kind === 'attempt.phase' ? 'Attempt phase: building' : 'fixture', ts: stamp(ms) });
  let log = '';
  const report = () => loadStory({ stateDir, target: '/unused', git: args =>
    args[0] === 'log' ? log : args[0] === 'symbolic-ref' ? 'main' : sha('a') });
  function build(goalId: string, digit: string, start: number, end: number, success: boolean, firstTry: boolean) {
    const attemptId = digit.repeat(32);
    const attempt = { goalId, attemptId, firstTry };
    journal(start, { ...attempt, kind: 'attempt.started' });
    journal(start, { ...attempt, kind: 'attempt.phase' });
    if (!success) {
      journal(end, { ...attempt, kind: 'attempt.failed', outcome: 'failed' });
      return;
    }
    const commit = sha(digit);
    journal(end - 3, { ...attempt, kind: 'check.finished', outcome: 'passed' });
    journal(end - 2, { ...attempt, kind: 'review.finished', outcome: 'approved' });
    journal(end - 1, { ...attempt, kind: 'health.finished', outcome: 'passed' });
    journal(end, { ...attempt, kind: 'attempt.succeeded', outcome: 'succeeded', commit });
    journal(end, { ...attempt, kind: 'goal.landed', outcome: 'landed', commit });
    const dir = join(stateDir, 'evidence', attemptId);
    const results = [{ passed: true, termination: 'exit', exitCode: 0, signal: null }];
    for (const file of ['gate.json', 'health.json']) writeJsonAtomic(join(dir, file), { results });
    writeJsonAtomic(join(dir, 'review.json'), { accept: true, reason: 'Fixture approved' });
    log = `\x1e${commit}\x1f1\x1fLand\x1fGoal-Id: ${goalId}\nContract-Hash: ${hash}\nAttempt-Id: ${attemptId}\n\x1f\n1\t0\ta.ts\n` + log;
  }

  const goalId = 'repair';
  journal(0, { goalId, kind: 'proposal.held', outcome: 'held' });
  journal(10, { goalId, kind: 'proposal.admitted', outcome: 'admitted' });
  journal(12, { goalId, kind: 'attempt.started', attemptId: 'baseline' });
  journal(15, { goalId, kind: 'health.finished', outcome: 'passed' });
  build(goalId, '1', 20, 30, false, true);
  journal(40, { goalId, kind: 'engine.started' });
  build(goalId, '2', 50, 70, false, false);
  journal(80, { goalId: 'other', kind: 'action.applied', category: 'retry' });
  build(goalId, '3', 90, 120, true, false);
  journal(130, { goalId, kind: 'attempt.started', attemptId: 'replay' });
  journal(140, { goalId: 'guided', kind: 'goal.queued', category: 'markdown' });
  build('guided', '4', 160, 170, false, true);
  journal(180, { goalId: 'guided', kind: 'action.applied', category: 'retry' });
  build('guided', '5', 200, 210, true, false);
  const story = report();
  const timing = story.goalTiming;
  assert.ok(timing);
  assert.deepEqual(timing.intervals.queueToLanding, { count: 2, meanMs: 90, medianMs: 90, p90Ms: 110 });
  assert.deepEqual(timing.intervals.automaticRecovery, { count: 1, meanMs: 90, medianMs: 90, p90Ms: 90 });
  assert.equal(timing.intervals.assistedRecovery.meanMs, 40);
  assert.equal(timing.samples[0].entrySource, 'markdown-observation');
  assert.deepEqual(timing.samples[1], {
    goalId, contractHash: hash, commit: sha('3'), entrySource: 'planner-admission', queueToLandingMs: 110,
    firstAttemptToLandingMs: 100, firstFailedAttemptToLandingMs: 100, firstFailureToLandingMs: 90,
    activeMs: 60, betweenAttemptsMs: 40, queueWaitMs: 10, recovery: 'automatic',
  });
  assert.match(formatStoryMarkdown(story), /Queue entry to landing \| 2 \| 90 ms \| 90 ms \| 110 ms/);
  assert.deepEqual(JSON.parse(formatStory(story, 'json')).goalTiming, timing);

  // A journal verdict is not a substitute for the private receipt.
  rmSync(join(stateDir, 'evidence', '5'.repeat(32), 'review.json'));
  journal(212, { goalId: 'legacy', kind: 'goal.queued', category: 'markdown' });
  journal(215, { goalId: 'legacy', kind: 'proposal.admitted', outcome: 'admitted', contractHash: 'c'.repeat(64) });
  build('legacy', '6', 220, 250, true, true);
  build('backwards', '7', 300, 280, true, true);
  build('mismatch', '8', 310, 320, true, true);
  log = log.replace(`Contract-Hash: ${hash}`, `Contract-Hash: ${'b'.repeat(64)}`);
  log = `\x1e${sha('9')}\x1f2\x1fUndo\x1fRollback-Of: ${sha('3')}\n\x1f\n` + log;
  const partial = report().goalTiming;
  assert.ok(partial);
  assert.deepEqual(partial.samples.map(s => s.goalId), ['legacy']);
  assert.deepEqual(partial.unfinished, ['waiting']);
  assert.equal(partial.samples[0].queueToLandingMs, null);
  assert.equal(partial.intervals.firstAttemptToLanding.meanMs, 30);
  assert.equal(partial.intervals.queueWait.meanMs, null);
  assert.deepEqual(partial.missingEvidence.map(item => item.goalId), ['mismatch', 'backwards', 'legacy', 'guided']);
  appendFileSync(join(stateDir, stateFiles.events), '{"version":');
  assert.ok(report().timingUnavailable);
}

function checkPrettyEvents(): void {
  const full = formatEventLine({ version: 1, ts: '2026-01-01T00:00:00Z', kind: 'goal.landed', goalId: 'g-1', summary: 'Landed\nfast\u0007!', commit: sha('a') });
  assert.doesNotMatch(full, /[\u0000-\u001f\u007f-\u009f]/);
  assert.ok(full.startsWith('2026-01-01T00:00:00Z  goal.landed  g-1  Landed'));
  assert.ok(full.includes(sha('a')));
  const minimal = formatEventLine({ version: 1, ts: '2026-01-01T00:00:00Z', kind: 'engine.paused', summary: '' });
  assert.equal(minimal, '2026-01-01T00:00:00Z  engine.paused  -');
}

function checkDoctor(): void {
  const present = new Set(['/usr/bin/sandbox-exec']);
  const tools: Record<string, string> = { git: '/usr/bin/git', copilot: '/opt/homebrew/bin/copilot', codex: '/opt/homebrew/bin/codex', claude: '/opt/homebrew/bin/claude' };
  const probes = (overrides: Partial<DoctorProbes> = {}): DoctorProbes => ({
    platform: 'darwin', execPath: '/opt/homebrew/bin/node', exists: path => present.has(path), which: name => tools[name], list: () => undefined, ...overrides,
  });
  const good = runDoctor(undefined, probes());
  assert.equal(good.ok, true);
  assert.ok(good.checks.every(check => check.status === 'pass'));

  const shimmed = runDoctor(undefined, probes({ which: name => name === 'codex' ? '/home/u/.local/share/mise/shims/codex' : tools[name] }));
  assert.equal(shimmed.ok, true);
  assert.equal(shimmed.checks.find(check => check.name === 'provider:codex')?.status, 'warn');

  const noSandbox = runDoctor(undefined, probes({ exists: () => false }));
  assert.equal(noSandbox.ok, false);
  assert.equal(noSandbox.checks.find(check => check.name === 'sandbox-exec')?.status, 'fail');
  assert.match(formatDoctor(noSandbox), /FAIL sandbox-exec/);

  const repo = runDoctor('/bare.git', probes({ exists: path => path === '/bare.git' || path === '/bare.git/HEAD' || present.has(path), list: path => path.endsWith('hooks') ? ['pre-commit'] : undefined }));
  assert.equal(repo.checks.find(check => check.name === 'bare-repo')?.status, 'fail');
  assert.equal(repo.checks.find(check => check.name === 'bare-repo-hooks')?.status, 'fail');

  const parsed = JSON.parse(formatDoctorJson(shimmed));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.checks[0].name, 'node');
}

function checkGuardrails(): void {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-guardrails-'));
  const reset = () => {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'README.md'), '# Clean\n\nSee [docs](docs/guide.md#top), [site](https://example.com), [anchor](#x).\n');
    writeFileSync(join(root, 'docs', 'guide.md'), '# Guide\n\n[back](../README.md?x=1)\n');
    writeFileSync(join(root, 'a.test.ts'), "// test.only( in a comment\nconst s = 'it.skip(';\ntest('ok', () => {});\n");
  };
  try {
    reset();
    const ok = runGuardrails(root);
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.violations, []);
    assert.match(formatGuardrails(ok), /guardrails: ok/);

    reset();
    writeFileSync(join(root, 'a.test.ts'), "test('ok', () => {});\ntest.only('x', () => {});\n");
    const focused = runGuardrails(root);
    assert.equal(focused.ok, false);
    assert.deepEqual(focused.violations.map(v => [v.rule, v.path, v.line]), [['no-focused-or-skipped-tests', 'a.test.ts', 2]]);

    reset();
    writeFileSync(join(root, 'notes.md'), `ok /home/u/x and /Users/example/y\npath ${'/' + 'Users'}/alice/secret\n`);
    const home = runGuardrails(root);
    assert.deepEqual(home.violations.map(v => [v.rule, v.path, v.line]), [['no-local-home-paths', 'notes.md', 2]]);

    reset();
    writeFileSync(join(root, 'docs', 'guide.md'), '[gone](missing.md#a)\n');
    const broken = runGuardrails(root);
    assert.deepEqual(broken.violations.map(v => [v.rule, v.path, v.line]), [['valid-relative-markdown-links', 'docs/guide.md', 1]]);
    assert.match(formatGuardrails(broken), /FAIL valid-relative-markdown-links docs\/guide\.md:1[\s\S]*guardrails: failed/);
    assert.equal(JSON.parse(formatGuardrailsJson(broken)).ok, false);

    const cli = (...args: string[]) => spawnSync(process.execPath, ['--no-addons', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', join(import.meta.dirname, 'main.ts'), ...args], { encoding: 'utf8' });
    assert.equal(cli('guardrails', root, '--json').status, 1);
    reset();
    assert.equal(cli('guardrails', root, '--json').status, 0);
    assert.equal(cli('guardrails', root, '--bogus').status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}


function checkTelemetry(): void {
  const empty = mkdtempSync(join(tmpdir(), 'maxxing-telemetry-empty-'));
  const state = mkdtempSync(join(tmpdir(), 'maxxing-telemetry-'));
  try {
    const blank = buildTelemetry(empty);
    assert.deepEqual(blank.totals, { attempts: 0, landed: 0, failed: 0, firstTryLanded: 0, reworkLanded: 0, firstTryRate: null, parkedGoals: 0 });
    assert.deepEqual(blank.frictionPatterns, []);
    assert.deepEqual(blank.phases.checking, { count: 0, totalMs: 0, maxMs: 0, avgMs: null });
    assert.match(formatTelemetry(blank), /first-try rate: n\/a/);

    const sigA = telemetrySignature('check-failed', 'tests failed in /tmp/maxxing-run-abc123 at 2026-01-01T00:00:00Z');
    assert.equal(sigA, telemetrySignature('check-failed', 'tests failed in /tmp/maxxing-run-zzz999 at 2026-02-02T10:00:00Z'));
    const sigB = telemetrySignature('review-rejected', 'needs tests');
    const hash = (digit: string) => digit.repeat(64);
    writeFileSync(join(state, 'attempt-history.json'), JSON.stringify({
      [hash('1')]: { goalId: 'g1', history: { total: 2, attempts: [
        { attempt: 'g1-a1', strategy: 'direct', outcome: 'failed', category: 'check-failed', timestamp: '2026-01-01T00:00:00Z', signature: sigA },
        { attempt: 'g1-a2', strategy: 'direct', outcome: 'succeeded', timestamp: '2026-01-01T00:05:00Z' }] } },
      [hash('2')]: { goalId: 'g2', history: { total: 1, attempts: [{ attempt: 'g2-a1', strategy: 'direct', outcome: 'succeeded', timestamp: '2026-01-01T00:06:00Z' }] } },
      [hash('3')]: { goalId: 'g3', history: { total: 2, attempts: [
        { attempt: 'g3-a1', strategy: 'direct', outcome: 'failed', category: 'check-failed', timestamp: '2026-01-02T00:00:00Z', signature: sigA },
        { attempt: 'g3-a2', strategy: 'diagnose', outcome: 'failed', category: 'review-rejected', timestamp: '2026-01-02T00:01:00Z', signature: sigB }] } },
    }));
    writeFileSync(join(state, stateFiles.failures), JSON.stringify({ g3: { count: 2, reason: 'review rejected' }, g1: { count: 1, reason: 'x' } }));
    const emit = (kind: string, ts: string, attemptId: string, summary = kind) =>
      appendEvent(state, { kind: kind as never, ts, attemptId, goalId: attemptId.split('-')[0], summary });
    emit('attempt.phase', '2026-01-01T00:00:00Z', 'g1-a1', 'Attempt phase: building');
    emit('check.started', '2026-01-01T00:00:05Z', 'g1-a1');
    emit('check.finished', '2026-01-01T00:00:07Z', 'g1-a1');
    emit('attempt.phase', '2026-01-01T00:00:20Z', 'g1-a1', 'Attempt phase: reviewing');
    emit('attempt.failed', '2026-01-01T00:00:25Z', 'g1-a1');
    emit('check.started', '2026-01-01T00:00:30Z', 'g2-a1');
    emit('check.finished', '2026-01-01T00:00:34Z', 'g2-a1');
    emit('check.started', '2026-01-01T00:01:00Z', 'g3-a1');
    emit('check.finished', '2026-01-01T00:00:50Z', 'g3-a1');
    emit('check.started', '2026-01-01T00:02:00Z', 'g3-a2');

    const report = buildTelemetry(state);
    assert.deepEqual(report.totals, { attempts: 5, landed: 2, failed: 3, firstTryLanded: 1, reworkLanded: 1, firstTryRate: 0.5, parkedGoals: 1 });
    assert.equal(report.frictionPatterns.length, 2);
    assert.deepEqual(report.frictionPatterns[0], { signature: sigA, category: 'check-failed', count: 2, goals: ['g1', 'g3'], latestAttempt: 'g3-a1' });
    assert.equal(report.frictionPatterns[1].signature, sigB);
    assert.deepEqual(report.phases.checking, { count: 2, totalMs: 6000, maxMs: 4000, avgMs: 3000 });
    assert.deepEqual(report.phases.building, { count: 1, totalMs: 20000, maxMs: 20000, avgMs: 20000 });
    assert.deepEqual(report.phases.reviewing, { count: 1, totalMs: 5000, maxMs: 5000, avgMs: 5000 });
    assert.deepEqual(report.phases.health, { count: 0, totalMs: 0, maxMs: 0, avgMs: null });

    const text = formatTelemetry(report);
    assert.match(text, /first-try rate: 50\.0%/);
    assert.match(text, /2x check-failed/);
    assert.match(text, /checking: count=2 total=6000ms max=4000ms avg=3000ms/);
    assert.deepEqual(JSON.parse(formatTelemetryJson(report)), JSON.parse(JSON.stringify(report)));
    const cli = (...args: string[]) => spawnSync(process.execPath, ['--no-addons', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', join(import.meta.dirname, 'main.ts'), ...args], { encoding: 'utf8' });
    const json = cli('telemetry', state, '--json');
    assert.equal(json.status, 0);
    assert.equal(JSON.parse(json.stdout).totals.landed, 2);
    assert.equal(cli('telemetry', state, '--bogus').status, 2);
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
}

function checkImprovements(): void {
  const empty = mkdtempSync(join(tmpdir(), 'maxxing-improve-empty-'));
  const state = mkdtempSync(join(tmpdir(), 'maxxing-improve-'));
  try {
    assert.deepEqual(findImprovementProposals(empty).proposals, []);
    assert.match(formatImprovements(findImprovementProposals(empty)), /No recurring/);

    const sigA = telemetrySignature('check-failed', 'tests failed in /tmp/maxxing-run-abc123');
    const sigB = telemetrySignature('review-rejected', 'needs tests');
    const sigSolo = telemetrySignature('timeout', 'solo failure');
    const row = (attempt: string, category: string, signature: string) =>
      ({ attempt, strategy: 'direct', outcome: 'failed', category, timestamp: '2026-01-01T00:00:00Z', signature });
    const entry = (digit: string, goalId: string, attempts: unknown[]) => [digit.repeat(64), { goalId, history: { attempts } }];
    writeFileSync(join(state, 'attempt-history.json'), JSON.stringify(Object.fromEntries([
      entry('1', 'g1', [row('a1', 'check-failed', sigA), row('a2', 'check-failed', sigA), row('s1', 'timeout', sigSolo)]),
      entry('2', 'g2', [row('a3', 'check-failed', sigA), row('b1', 'review-rejected', sigB)]),
      entry('3', 'g3', [row('a4', 'check-failed', sigA), row('b2', 'review-rejected', sigB), row('b3', 'review-rejected', sigB)]),
      entry('4', 'g3', [row('a5', 'check-failed', sigA), row('a6', 'check-failed', sigA), row('a7', 'check-failed', sigA)]),
    ])));
    const before = JSON.stringify(findImprovementProposals(state));
    const { proposals } = findImprovementProposals(state);
    assert.equal(JSON.stringify(findImprovementProposals(state)), before);
    assert.equal(proposals.length, 2);
    assert.ok(!proposals.some(proposal => proposal.signature === sigSolo));
    assert.equal(proposals[0].signature, sigA);
    assert.deepEqual(proposals[0].goals, ['g1', 'g2', 'g3']);
    assert.equal(proposals[0].occurrences, 7);
    assert.equal(proposals[0].evidencePaths.length, 5);
    assert.ok(proposals[0].evidencePaths.every(path => /^evidence\/a\d$/.test(path)));
    assert.match(proposals[0].id, /^improve-[a-f0-9]{8}$/);
    assert.notEqual(proposals[0].id, proposals[1].id);
    assert.deepEqual(proposals[1].goals, ['g2', 'g3']);
    assert.equal(proposals[1].occurrences, 3);
    assert.match(proposals[0].markdownDraft, /executable guardrail/);
    assert.match(proposals[0].markdownDraft, /root cause/);
    assert.match(formatImprovements({ proposals }), /\.maxxing\/goals\/improve-[a-f0-9]{8}\.md/);

    // failures.json counts weigh into occurrences
    const counted = mkdtempSync(join(tmpdir(), 'maxxing-improve-counts-'));
    try {
      writeFileSync(join(counted, stateFiles.failures), JSON.stringify({ g1: { count: 5, reason: 'x' }, g2: { count: 1, reason: 'x' } }));
      const [only] = findImprovementProposals(counted).proposals;
      assert.equal(only.occurrences, 6);
      assert.deepEqual(only.goals, ['g1', 'g2']);
      const signature = telemetrySignature('patch-failed', 'x');
      writeFileSync(join(counted, 'attempt-history.json'), JSON.stringify(Object.fromEntries([
        entry('1', 'g1', [row('first', 'patch-failed', signature), row('retry', 'patch-failed', signature)]),
        entry('2', 'g2', [row('other', 'timeout', sigSolo)]),
      ])));
      const [mixed] = findImprovementProposals(counted).proposals;
      assert.equal(mixed.occurrences, 3, 'two recorded attempts plus the counter for the other goal, not both ledgers');
      assert.deepEqual(mixed.evidencePaths, ['evidence/first', 'evidence/retry']);
      assert.match(mixed.markdownDraft, /Latest recorded reason: x/);
    } finally {
      rmSync(counted, { recursive: true, force: true });
    }

    const cli = (...args: string[]) => spawnSync(process.execPath, ['--no-addons', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', join(import.meta.dirname, 'main.ts'), ...args], { encoding: 'utf8' });
    const json = cli('improvements', state, '--json');
    assert.equal(json.status, 0);
    assert.deepEqual(JSON.parse(json.stdout), JSON.parse(formatImprovementsJson({ proposals })));
    assert.equal(cli('improvements', state, '--bogus').status, 2);
    assert.equal(JSON.stringify(findImprovementProposals(state)), before);

    const reason = 'checks rejected';
    const signature = telemetrySignature('check-failed', reason);
    const history: Record<string, unknown> = {};
    function trial(goalId: string, digit: string, result: 'repeat' | 'success' | 'assisted' | 'changed') {
      const contractHash = digit.repeat(64);
      const first = row(`${goalId}-first`, 'check-failed', signature);
      const next = result === 'success' ? { attempt: `${goalId}-retry`, outcome: 'succeeded' } :
        row(`${goalId}-retry`, 'check-failed', result === 'changed' ? telemetrySignature('check-failed', 'other') : signature);
      history[contractHash] = { goalId, history: { attempts: [first, next] } };
      const common = { goalId, contractHash, summary: 'Fixture' };
      appendEvent(state, { ...common, kind: 'attempt.started', attemptId: first.attempt });
      appendEvent(state, { ...common, kind: 'attempt.failed', attemptId: first.attempt, category: first.category });
      if (result === 'assisted') appendEvent(state, { kind: 'action.applied', category: 'pause', summary: 'Pause' });
      appendEvent(state, { ...common, kind: 'attempt.started', attemptId: next.attempt });
      appendEvent(state, { ...common, kind: result === 'success' ? 'attempt.succeeded' : 'attempt.failed',
        attemptId: next.attempt, category: result === 'success' ? undefined : first.category });
      writeFileSync(join(state, 'attempt-history.json'), JSON.stringify(history));
    }
    trial('z-discovery', '1', 'success');
    trial('a-held-out', '2', 'repeat');
    const replay = () => JSON.parse(cli('improvements', state, '--json').stdout).proposals[0].retryReplay;
    assert.deepEqual(replay(), { discoveryGoal: 'z-discovery', repeated: 1, changed: 0, successesAtRisk: 0,
      unscored: 0, recommendation: 'investigate' });
    trial('intervened', '3', 'assisted');
    assert.equal(replay().recommendation, 'insufficient-evidence');
    trial('different', '4', 'changed');
    trial('recovered', '5', 'success');
    assert.deepEqual(replay(), { discoveryGoal: 'z-discovery', repeated: 1, changed: 1, successesAtRisk: 1,
      unscored: 1, recommendation: 'keep-retries' });
    assert.match(cli('improvements', state).stdout, /Keep retries/);
    appendFileSync(join(state, stateFiles.events), '{"version":1,');
    assert.throws(() => findImprovementProposals(state), /Incomplete event journal/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
}

function checkExperiments(): void {
  const state = mkdtempSync(join(tmpdir(), 'maxxing-experiments-'));
  try {
    const cli = (...args: string[]) => spawnSync(process.execPath, ['--no-addons', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', join(import.meta.dirname, 'main.ts'), ...args], { encoding: 'utf8' });
    const hyp = (id: string, ...extra: string[]) => cli('hypothesis', state, id, '--claim', 'Shorter prompts reduce rework', '--baseline', 'Current prompt rework rate',
      '--comparison', 'Compare rework across ten goals', '--rule', 'Supported only if rework falls by a fifth', ...extra);
    const fin = (id: string, ...extra: string[]) => cli('finalize-experiment', state, id, '--experiment', 'exp-1', '--observation', 'Rework fell from 30% to 20%',
      '--result', 'supported', '--decision', 'Keep the shorter prompt', ...extra);
    const failure = (run: { status: number | null; stderr: string }, pattern: RegExp) => {
      assert.equal(run.status, 1);
      assert.match(run.stderr, pattern);
    };
    mkdirSync(join(state, 'comparisons'));
    writeFileSync(join(state, 'comparisons', 'done.json'), '{"completed":true}');
    writeFileSync(join(state, 'comparisons', 'open.json'), '{"completed":false}');
    writeFileSync(join(state, 'attempt-history.json'), '{}');
    writeFileSync(join(state, 'evidence.json'), '{}');
    mkdirSync(join(state, 'retry-requests'));
    writeFileSync(join(state, 'retry-requests', 'g1.json'), '{}');
    symlinkSync(join(state, 'evidence.json'), join(state, 'link.json'));
    appendEvent(state, { kind: 'attempt.phase' as never, goalId: 'g1', attemptId: 'g1-a1', summary: 'x' });

    failure(fin('h1', '--comparison', 'record:comparisons/done.json', '--evidence', 'record:evidence.json'), /not registered/);
    const registered = hyp('h1');
    assert.equal(registered.status, 0);
    const first = JSON.parse(registered.stdout);
    assert.equal(first.study, 'prospective');
    assert.match(first.registeredAt, /Z$/);
    const replay = hyp('h1');
    assert.equal(replay.status, 0);
    assert.equal(JSON.parse(replay.stdout).registeredAt, first.registeredAt);
    failure(cli('hypothesis', state, 'h1', '--claim', 'Different claim entirely', '--baseline', 'b', '--comparison', 'c', '--rule', 'Some other rule'), /Conflicting hypothesis/);
    failure(cli('hypothesis', state, '../x', '--claim', 'Shorter prompts reduce rework', '--baseline', 'b', '--comparison', 'c', '--rule', 'rule text here'), /Invalid hypothesis id/);
    failure(cli('hypothesis', state, 'h2', '--claim', 'bad\u0007claim text here', '--baseline', 'b', '--comparison', 'c', '--rule', 'rule text here'), /control characters/);
    failure(cli('hypothesis', state, 'h2', '--claim', 'x'.repeat(501), '--baseline', 'b', '--comparison', 'c', '--rule', 'rule text here'), /exceeds/);
    failure(hyp('h2', '--replay-study', 'other'), /--replay-study/);

    const comparison = ['--comparison', 'record:comparisons/done.json'];
    failure(fin('h1', '--comparison', 'record:retry-requests/g1.json', '--evidence', 'record:evidence.json'), /completed comparison/);
    failure(fin('h1', '--comparison', 'record:comparisons/open.json', '--evidence', 'record:evidence.json'), /completed: true/);
    failure(fin('h1', '--comparison', 'record:attempt-history.json', '--evidence', 'record:evidence.json'), /completed comparison/);
    failure(fin('h1', ...comparison), /--evidence/);
    failure(fin('h1', ...comparison, '--evidence', 'record:missing.json'), /does not resolve/);
    failure(fin('h1', ...comparison, '--evidence', 'record:link.json'), /symlink/);
    failure(fin('h1', ...comparison, '--evidence', 'record:../outside.json'), /Invalid --evidence/);
    failure(fin('h1', ...comparison, '--evidence', 'record:retry-requests/g1.json'), /must not reference/);
    failure(fin('h1', ...comparison, '--evidence', 'attempt:nope'), /does not resolve/);
    failure(fin('h1', ...comparison, '--evidence', 'unit-tests:42'), /record:PATH/);
    failure(cli('finalize-experiment', state, 'h1', '--experiment', 'exp-1', '--observation', 'o', '--result', 'great', '--decision', 'd', ...comparison, '--evidence', 'record:evidence.json'), /--result/);
    failure(fin('h1', ...comparison, '--evidence', 'record:evidence.json', '--verification', 'independent'), /--verifier/);

    const done = fin('h1', ...comparison, '--evidence', 'record:evidence.json', '--evidence', 'attempt:g1-a1');
    assert.equal(done.status, 0, done.stderr);
    const record = JSON.parse(done.stdout);
    assert.deepEqual(record.verification, { kind: 'agent-recorded' });
    assert.equal(record.registeredAt, first.registeredAt);
    assert.match(record.completedAt, /Z$/);
    const again = fin('h1', ...comparison, '--evidence', 'record:evidence.json', '--evidence', 'attempt:g1-a1');
    assert.equal(again.status, 0);
    assert.equal(JSON.parse(again.stdout).completedAt, record.completedAt);
    failure(fin('h1', ...comparison, '--evidence', 'record:evidence.json'), /Conflicting experiment/);
    failure(cli('finalize-experiment', state, 'h1', '--experiment', 'exp-2', '--observation', 'o', '--result', 'rejected', '--decision', 'd', ...comparison, '--evidence', 'record:evidence.json'), /already has/);

    assert.equal(hyp('h3').status, 0);
    const independent = cli('finalize-experiment', state, 'h3', '--experiment', 'exp-3', '--observation', 'o', '--result', 'inconclusive', '--decision', 'd',
      ...comparison, '--evidence', 'record:evidence.json', '--verification', 'independent', '--verifier', 'record:evidence.json');
    assert.equal(independent.status, 0, independent.stderr);
    assert.deepEqual(JSON.parse(independent.stdout).verification, { kind: 'independent', ref: 'record:evidence.json' });

    assert.equal(hyp('h4', '--replay-study', 'retry-analysis').status, 0);
    const replayed = cli('finalize-experiment', state, 'h4', '--experiment', 'exp-4', '--observation', 'o', '--result', 'rejected', '--decision', 'd',
      '--comparison', 'record:attempt-history.json', '--evidence', 'record:attempt-history.json');
    assert.equal(replayed.status, 0, replayed.stderr);
    assert.equal(JSON.parse(replayed.stdout).study, 'retry-analysis-replay');

    const linked = mkdtempSync(join(tmpdir(), 'maxxing-experiments-link-'));
    try {
      symlinkSync(linked, join(state, 'redirect'));
      renameSync(join(state, 'experiments'), join(state, 'experiments-real'));
      symlinkSync(linked, join(state, 'experiments'));
      assert.equal(hyp('h5').status, 1);
      assert.deepEqual(readdirSync(linked), []);
    } finally {
      rmSync(linked, { recursive: true, force: true });
    }
    failure(cli('hypothesis', join(state, 'missing'), 'h6', '--claim', 'Shorter prompts reduce rework', '--baseline', 'b', '--comparison', 'c', '--rule', 'rule text here'), /does not exist/);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
}

async function checkMalformedLoopEventSink(): Promise<void> {
  const tip = 'c'.repeat(40);
  const sink = { emit() { throw new TypeError('malformed sink used'); }, begin: 'bad' } as never;
  const planner = (fail: boolean) => ({
    objective: 'Fixture', reviewer: { provider: 'copilot', model: 'fixture-reviewer', effort: 'low' } as const,
    manifestGoals: [], target: { scope: () => true, checks: [['true']], workspace: true, hillIds: ['fixture-hill'] },
    readTip: () => tip, readObjective: () => 'Fixture', readTree: () => ({ paths: ['file'], sizes: new Map([['file', 1]]) }),
    async infer(): Promise<string> { return assert.fail('Used patch inference'); },
    async planInWorkspace(): Promise<string> {
      if (fail) throw new Error('planner offline');
      return JSON.stringify({ goals: [], reason: 'Nothing further' });
    },
    now: () => Date.UTC(2026, 0, 1), readFailures: () => '{}',
    readState: () => undefined, writeState: () => {},
  });
  const run = (fail: boolean) => runLoop([], {
    readLanded: () => new Set(), runGoal: () => assert.fail('Unexpected dispatch'), reportFailure: () => assert.fail('Not a goal'),
  }, planner(fail) as never, undefined, { events: sink, history: undefined as never });
  assert.equal((await run(false)).status ?? 0, 0);
  // The planner's own error surfaces, not a TypeError from event emission.
  await assert.rejects(run(true), error => !(error instanceof TypeError) && /planner offline/.test(String((error as Error).cause ?? error)));
}

export async function validateOperatorFixture(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-operator-'));
  try {
    await checkMalformedLoopEventSink();
    checkLogParsing();
    checkPrettyEvents();
    checkLandedMatching();
    checkFreshState(root);
    checkInferenceUsage(root);
    checkScenario(root);
    await checkFollow(root);
    checkStory(root);
    checkGoalTiming(root);
    checkDoctor();
    checkGuardrails();
    checkTelemetry();
    checkImprovements();
    checkExperiments();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await validateOperatorFixture();
  console.log('PASS native operator');
}
