import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPlannerSteeringBlock, buildWorkerSteeringBlock, defaultProtectedPaths, hillSection, isProtectedPath, loadSteering, parseSteeringConfig, resolveLandingMode, resolveRepoPath } from './native_steering.ts';
import { detectProject, formatInitResult, initRepository } from './native_init.ts';
import { loadMarkdownGoals } from './native_markdown_goals.ts';
import { consumePendingActions, decideApproval, dismissGoal, drainEngine, pauseEngine, readDrain, readPause, readRejectionFeedback, requestGoalRetry, resumeEngine, StaleApprovalError } from './native_actions.ts';
import { appendEvent, pendingApprovals, readEvents, stateFiles } from './native_operator_state.ts';

function checkConfig(): void {
  const empty = parseSteeringConfig(undefined);
  assert.equal(empty.landing, 'land');
  assert.equal(empty.goalsDir, 'maxxing/goals');
  const config = parseSteeringConfig({
    version: 1, goalsDir: 'goals/', landing: 'pr', checks: ['npm test'],
    pathRules: [{ path: 'src/billing/', landing: 'human' }], protectedPaths: ['SECURITY.md'], selfAutonomy: { landing: 'human' },
    routes: {
      copilotBuilder: { provider: 'copilot', model: 'claude-sonnet-5.5', effort: 'medium' },
      copilotReviewer: { provider: 'copilot', model: 'gpt-5.3-codex', effort: 'low' },
    },
  });
  assert.equal(config.goalsDir, 'goals');
  assert.deepEqual(config.pathRules, [{ path: 'src/billing/', landing: 'human' }]);
  assert.deepEqual(config.routes, {
    copilotBuilder: { provider: 'copilot', model: 'claude-sonnet-5.5', effort: 'medium' },
    copilotReviewer: { provider: 'copilot', model: 'gpt-5.3-codex', effort: 'low' },
  });
  for (const [input, pattern] of [
    [{ surprise: true }, /unknown field/],
    [{ version: 2 }, /version/],
    [{ landing: 'yolo' }, /landing/],
    [{ goalsDir: '../goals' }, /goalsDir/],
    [{ ambition: '/etc/passwd' }, /ambition/],
    [{ hills: 'docs/*.md' }, /hills/],
    [{ constraints: 'maxxing/' }, /file/],
    [{ pathRules: [{ path: 'src/**', landing: 'pr' }] }, /pathRules/],
    [{ protectedPaths: ['a\\b'] }, /protectedPaths/],
    [{ selfAutonomy: { landing: 'land', extra: 1 } }, /selfAutonomy/],
    [{ routes: { bogus: { provider: 'copilot', model: 'm', effort: 'low' } } }, /unexpected field/],
    [{ routes: { copilotBuilder: { provider: 'openai', model: 'm', effort: 'low' } } }, /expected copilot provider/],
    [[], /object/],
  ] as const) {
    assert.throws(() => parseSteeringConfig(input), pattern, JSON.stringify(input));
  }
}

function checkLoading(root: string): void {
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'maxxing'), { recursive: true });
  const missing = loadSteering(repo);
  assert.equal(missing.configFound, false);
  assert.equal(missing.ambition, undefined);
  assert.deepEqual(missing.protectedPaths, defaultProtectedPaths);

  writeFileSync(join(repo, 'maxxing.json'), JSON.stringify({ protectedPaths: ['SECURITY.md'], landing: 'pr' }));
  writeFileSync(join(repo, 'maxxing', 'ambition.md'), '# Ambition\n\nShip a tiny, fast CLI.\n');
  writeFileSync(join(repo, 'maxxing', 'hills.md'), '# Hills\n\n## Fast Feedback\n\nChecks under 2s.\n\n### Detail\n\nKeep it.\n\n## Docs\n\nExplain everything.\n');
  writeFileSync(join(repo, 'maxxing', 'constraints.md'), 'Never add dependencies.\n');
  const steering = loadSteering(repo);
  assert.equal(steering.configFound, true);
  assert.equal(steering.config.landing, 'pr');
  assert.equal(steering.constraints?.text, 'Never add dependencies.');
  assert.ok(steering.protectedPaths.includes('SECURITY.md'));
  assert.ok(steering.protectedPaths.includes('AGENTS.md'));

  assert.equal(hillSection(steering.hills?.text, 'fast feedback'), '## Fast Feedback\n\nChecks under 2s.\n\n### Detail\n\nKeep it.');
  assert.equal(hillSection(steering.hills?.text, 'Missing'), undefined);
  const worker = buildWorkerSteeringBlock(steering, { hill: 'Fast Feedback' });
  assert.match(worker, /Never add dependencies/);
  assert.match(worker, /Checks under 2s/);
  assert.doesNotMatch(worker, /Explain everything/);
  assert.match(worker, /require operator approval: .*maxxing\.json/);
  assert.ok(Buffer.byteLength(buildWorkerSteeringBlock(steering, { maxBytes: 200 })) <= 200);

  const planner = buildPlannerSteeringBlock(steering, { recentLandings: ['abc123 Add cache'], friction: [{ id: 'slow-test', reason: 'timed out\ntwice' }] });
  assert.match(planner.text, /Ship a tiny, fast CLI/);
  assert.match(planner.text, /abc123 Add cache/);
  assert.match(planner.text, /slow-test: timed out twice/);
  assert.equal(planner.steeringHash, steering.steeringHash);
  const sameSteering = buildPlannerSteeringBlock(steering, { recentLandings: ['def456 Other'] });
  assert.equal(sameSteering.steeringHash, planner.steeringHash);
  writeFileSync(join(repo, 'maxxing', 'hills.md'), '# Hills\n\n## New Hill\n');
  assert.notEqual(loadSteering(repo).steeringHash, steering.steeringHash);
  writeFileSync(join(repo, 'maxxing.json'), JSON.stringify({ landing: 'human' }));
  assert.equal(loadSteering(repo).steeringHash, loadSteering(repo).steeringHash);

  writeFileSync(join(repo, 'maxxing.json'), '{ nope');
  assert.throws(() => loadSteering(repo), /malformed JSON/);
  writeFileSync(join(repo, 'maxxing.json'), '{}');

  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'constraints.md'), 'leaked');
  rmSync(join(repo, 'maxxing', 'constraints.md'));
  symlinkSync(join(outside, 'constraints.md'), join(repo, 'maxxing', 'constraints.md'));
  assert.throws(() => loadSteering(repo), /escapes the repository/);
  rmSync(join(repo, 'maxxing', 'constraints.md'));
  symlinkSync(outside, join(repo, 'linked'));
  assert.throws(() => resolveRepoPath(repo, 'linked/new.md'), /escapes the repository/);
  assert.throws(() => resolveRepoPath(repo, '../outside/constraints.md'), /\.\./);
  assert.equal(resolveRepoPath(repo, 'maxxing/new.md'), undefined);
}

function checkLanding(): void {
  const config = parseSteeringConfig({ landing: 'land', pathRules: [{ path: 'src/billing/', landing: 'pr' }, { path: 'docs/legal.md', landing: 'off' }], selfAutonomy: { landing: 'human' } });
  assert.deepEqual(resolveLandingMode({ paths: ['src/app.ts'], config }), { mode: 'land', reasons: ['config landing is land'] });
  assert.equal(resolveLandingMode({ paths: ['src/Billing/charge.ts'], config }).mode, 'pr');
  assert.equal(resolveLandingMode({ paths: ['src/billing/charge.ts', 'maxxing/constraints.md'], config }).mode, 'human');
  assert.equal(resolveLandingMode({ paths: ['docs/legal.md', 'AGENTS.md'], config }).mode, 'off');
  assert.equal(resolveLandingMode({ paths: ['src/app.ts'], config, selfTarget: true }).mode, 'human');
  assert.equal(resolveLandingMode({ paths: ['src/app.ts'], config, goalApproval: 'human' }).mode, 'human');
  const strict = resolveLandingMode({ paths: ['src/billing/a.ts', 'maxxing.json'], config: { ...config, landing: 'pr' } });
  assert.equal(strict.mode, 'human');
  assert.deepEqual(strict.reasons, ['config landing is pr', 'protected steering path maxxing.json requires human']);
  assert.equal(isProtectedPath('agents.md'), true);
  assert.equal(isProtectedPath('docs/AGENTS.md'), false);
  assert.equal(isProtectedPath('vendor/x.js', ['vendor/']), true);
}

export function validateSteeringFixture(): void {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-steering-'));
  try {
    checkConfig();
    checkLoading(root);
    checkLanding();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  validateSteeringFixture();
  console.log('PASS native steering');
}

function fixture(root: string, name: string, files: Readonly<Record<string, string>>): string {
  const dir = join(root, name);
  mkdirSync(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function checkDetection(root: string): void {
  const node = fixture(root, 'node', {
    'package.json': JSON.stringify({ scripts: { lint: 'eslint .', typecheck: 'tsc --noEmit', test: 'node --test', build: 'tsc' } }),
    'pnpm-lock.yaml': '',
  });
  assert.deepEqual(detectProject(node), { toolchains: ['node'], checks: ['pnpm run lint', 'pnpm run typecheck', 'pnpm test'] });
  const defaultTest = fixture(root, 'npm-default', { 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
  assert.deepEqual(detectProject(defaultTest).checks, []);
  const yarn = fixture(root, 'yarn', { 'package.json': JSON.stringify({ scripts: { test: 'jest' } }), 'yarn.lock': '' });
  assert.deepEqual(detectProject(yarn).checks, ['yarn run test']);
  const broken = fixture(root, 'broken-node', { 'package.json': '{ not json' });
  assert.deepEqual(detectProject(broken), { toolchains: ['node'], checks: [] });
  const many = fixture(root, 'many', {
    'src/App/App.csproj': '<Project />', 'go.mod': 'module x', 'Package.swift': '// swift', 'Gemfile': '', 'spec/a_spec.rb': '',
    'pyproject.toml': '[tool.pytest.ini_options]\n',
  });
  assert.deepEqual(detectProject(many), {
    toolchains: ['dotnet', 'go', 'swift', 'ruby', 'python'],
    checks: ['dotnet build', 'dotnet test', 'go test ./...', 'swift test', 'bundle exec rspec', 'python -m pytest'],
  });
  const rake = fixture(root, 'rake', { 'Gemfile': '', 'Rakefile': '', 'pyproject.toml': '[project]\nname = "x"\n' });
  assert.deepEqual(detectProject(rake), { toolchains: ['ruby', 'python'], checks: ['bundle exec rake test'] });
  assert.deepEqual(detectProject(fixture(root, 'empty', {})), { toolchains: [], checks: [] });
}

function checkInit(root: string): void {
  const repo = fixture(root, 'repo', { 'go.mod': 'module x', '.gitignore': 'node_modules' });
  const first = initRepository(repo, { ambition: 'Be the fastest tiny tool.' });
  assert.deepEqual(first.created, ['.maxxing/config.json', '.maxxing/ambition.md', '.maxxing/hills.md', '.maxxing/constraints.md', '.maxxing/goals/.gitkeep']);
  assert.deepEqual(first.updated, ['.gitignore']);
  assert.deepEqual(first.skipped, []);
  assert.equal(readFileSync(join(repo, '.gitignore'), 'utf8'), 'node_modules\n/.maxxing/state/\n');
  assert.deepEqual(JSON.parse(readFileSync(join(repo, '.maxxing', 'config.json'), 'utf8')), { version: 1, goalsDir: '.maxxing/goals', landing: 'land' });
  const steering = loadSteering(repo);
  assert.deepEqual(steering.config.checks, []);
  assert.match(formatInitResult(first), /^Suggested checks \(add to goal frontmatter\): go test \.\/\.\.\.$/m);
  assert.match(steering.ambition?.text ?? '', /fastest tiny tool/);

  writeFileSync(join(repo, '.maxxing', 'constraints.md'), 'mine\n');
  const second = initRepository(repo, { example: true });
  assert.deepEqual(second.created, ['.maxxing/goals/example-readme-section.md']);
  assert.deepEqual(second.skipped, ['.maxxing/config.json', '.maxxing/ambition.md', '.maxxing/hills.md', '.maxxing/constraints.md']);
  assert.deepEqual(second.updated, []);
  assert.equal(readFileSync(join(repo, '.maxxing', 'constraints.md'), 'utf8'), 'mine\n');
  const goals = loadMarkdownGoals(join(repo, '.maxxing', 'goals'));
  assert.deepEqual(goals.invalid, []);
  assert.deepEqual(goals.goals.map(goal => goal.id), ['example-readme-section']);
  assert.match(formatInitResult(second), /skipped \.maxxing\/config\.json \(already exists\)/);

  const fresh = fixture(root, 'fresh', {});
  const freshResult = initRepository(fresh);
  assert.equal(freshResult.created.at(-1), '.gitignore');
  assert.match(formatInitResult(freshResult), /none detected \(add checks: to each goal file\)/);
  assert.equal(readFileSync(join(fresh, '.gitignore'), 'utf8'), '/.maxxing/state/\n');

  const outside = fixture(root, 'outside', {});
  const linked = fixture(root, 'linked', {});
  symlinkSync(outside, join(linked, '.maxxing'));
  assert.throws(() => initRepository(linked), /symlinked directory \.maxxing/);
  assert.deepEqual(detectProject(outside), { toolchains: [], checks: [] });
  const linkedIgnore = fixture(root, 'linked-ignore', {});
  symlinkSync(join(outside, 'ignore'), join(linkedIgnore, '.gitignore'));
  assert.throws(() => initRepository(linkedIgnore), /\.gitignore/);
  assert.equal(existsSync(join(linked, '.maxxing', 'config.json')) || existsSync(join(linkedIgnore, '.maxxing', 'config.json')), false);
  assert.throws(() => initRepository(join(root, 'missing')), /not a directory/);
}

export function validateInitFixture(): void {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-init-'));
  try {
    checkDetection(root);
    checkInit(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  validateInitFixture();
  console.log('PASS native init');
}

const commitA = 'a'.repeat(40);
const commitB = 'b'.repeat(40);

function clock(start = Date.parse('2026-01-01T00:00:00Z')): () => Date {
  let tick = 0;
  return () => new Date(start + 1000 * tick++);
}

function requestApproval(stateDir: string, goalId: string, attemptId: string, commit: string): void {
  appendEvent(stateDir, { kind: 'approval.requested', goalId, attemptId, commit, summary: 'Ready for review' });
}

function checkPauseDrain(stateDir: string): void {
  const now = clock();
  const first = pauseEngine(stateDir, 'deploy\u0000 freeze', { now });
  assert.equal(first.reason, 'deploy freeze');
  assert.deepEqual(pauseEngine(stateDir, 'other', { now }), first, 'pause is idempotent');
  assert.deepEqual(readPause(stateDir), first);
  drainEngine(stateDir, 'maintenance', { now });
  assert.ok(readDrain(stateDir));
  assert.deepEqual(consumePendingActions(stateDir).paused, first);
  assert.ok(consumePendingActions(stateDir).draining);
  assert.equal(resumeEngine(stateDir, { now }).resumed, true);
  assert.equal(readPause(stateDir), undefined);
  assert.equal(readDrain(stateDir), undefined);
  assert.equal(resumeEngine(stateDir, { now }).resumed, false, 'resume of a running engine is a no-op');
  const events = readEvents(stateDir);
  assert.ok(events.every(event => event.kind === 'action.applied'));
  assert.deepEqual(events.map(event => event.category), ['pause', 'drain', 'resume']);
}

function checkRetryAndDismiss(stateDir: string): void {
  const long = 'x'.repeat(10_000);
  const retry = requestGoalRetry(stateDir, 'fix-login', `try smaller\r\n${long}`);
  assert.equal(retry.resetBudget, true);
  assert.ok(Buffer.byteLength(retry.guidance ?? '') <= 4096);
  assert.ok(retry.guidance?.startsWith('try smaller\n'));
  assert.throws(() => requestGoalRetry(stateDir, '../escape'), /goal id/i);
  assert.throws(() => dismissGoal(stateDir, 'Bad Id'), /goal id/i);

  dismissGoal(stateDir, 'fix-login', 'not needed');
  assert.equal(existsSync(join(stateDir, stateFiles.retryRequests, 'fix-login.json')), false, 'dismiss clears a pending retry');
  requestGoalRetry(stateDir, 'fix-login');
  assert.equal(existsSync(join(stateDir, stateFiles.dismissed, 'fix-login.json')), false, 'retry clears a dismissal');

  dismissGoal(stateDir, 'old-idea');
  const first = consumePendingActions(stateDir);
  assert.deepEqual(first.retries.map(item => item.goalId), ['fix-login']);
  assert.deepEqual(first.dismissed.map(item => item.goalId), ['old-idea']);
  const second = consumePendingActions(stateDir);
  assert.equal(second.retries.length, 0, 'retries are consumed once');
  assert.deepEqual(second.dismissed.map(item => item.goalId), ['old-idea'], 'dismissals persist');
}

function checkApprovals(stateDir: string): void {
  assert.throws(() => decideApproval(stateDir, 'ship-it', { decision: 'approve', expectedAttemptId: 'a1', expectedCommit: commitA }), StaleApprovalError);
  requestApproval(stateDir, 'ship-it', 'a1', commitA);
  assert.throws(() => decideApproval(stateDir, 'ship-it', { decision: 'approve', expectedAttemptId: 'a1', expectedCommit: 'abc123' }), /full 40 or 64/);
  assert.throws(() => decideApproval(stateDir, 'ship-it', { decision: 'maybe' as 'approve', expectedAttemptId: 'a1', expectedCommit: commitA }), /approve or reject/);
  assert.throws(() => decideApproval(stateDir, 'ship-it', { decision: 'approve', expectedAttemptId: 'a1', expectedCommit: commitB }), StaleApprovalError);

  decideApproval(stateDir, 'ship-it', { decision: 'reject', expectedAttemptId: 'a1', expectedCommit: commitA, feedback: 'add a test' });
  const rejected = consumePendingActions(stateDir);
  assert.deepEqual(rejected.approvals.map(item => item.decision), ['reject']);
  assert.equal(pendingApprovals(readEvents(stateDir)).has('ship-it'), false, 'consuming settles the request');

  requestApproval(stateDir, 'ship-it', 'a2', commitB);
  assert.throws(() => decideApproval(stateDir, 'ship-it', { decision: 'approve', expectedAttemptId: 'a1', expectedCommit: commitA }), StaleApprovalError,
    'an old attempt cannot be approved after a new one is waiting');
  decideApproval(stateDir, 'ship-it', { decision: 'reject', expectedAttemptId: 'a2', expectedCommit: commitB, feedback: 'name the flag' });
  consumePendingActions(stateDir);
  assert.deepEqual(readRejectionFeedback(stateDir, 'ship-it').map(item => item.feedback), ['add a test', 'name the flag']);

  // A decision that was valid when written becomes stale if the engine moved on before the next tick.
  requestApproval(stateDir, 'ship-it', 'a3', commitA);
  decideApproval(stateDir, 'ship-it', { decision: 'approve', expectedAttemptId: 'a3', expectedCommit: commitA });
  const moved = new Map([['ship-it', { goalId: 'ship-it', attemptId: 'a4', commit: commitB, requestedAt: '', summary: '' }]]);
  const stale = consumePendingActions(stateDir, { pendingApprovals: moved });
  assert.equal(stale.approvals.length, 0);
  assert.equal(stale.staleApprovals.length, 1);
  assert.equal(existsSync(join(stateDir, stateFiles.approvals, 'ship-it.json')), false, 'stale approvals are discarded');
  assert.equal(readEvents(stateDir, { kind: 'approval.stale' }).length, 1);

  requestApproval(stateDir, 'other-goal', 'b1', commitA);
  decideApproval(stateDir, 'other-goal', { decision: 'approve', expectedAttemptId: 'b1', expectedCommit: commitA });
  const applied = consumePendingActions(stateDir);
  assert.deepEqual(applied.approvals.map(item => [item.goalId, item.decision]), [['other-goal', 'approve']]);
  assert.equal(readEvents(stateDir, { kind: 'approval.decided', goalId: 'other-goal' })[0]?.outcome, 'approve');
}

function checkInvalidFiles(stateDir: string): void {
  mkdirSync(join(stateDir, stateFiles.retryRequests), { recursive: true });
  writeFileSync(join(stateDir, stateFiles.retryRequests, 'broken.json'), '{nope');
  writeFileSync(join(stateDir, stateFiles.retryRequests, 'Bad Name.json'), '{}');
  mkdirSync(join(stateDir, stateFiles.approvals), { recursive: true });
  writeFileSync(join(stateDir, stateFiles.approvals, 'mismatch.json'), JSON.stringify({ goalId: 'different', decision: 'approve', expectedAttemptId: 'a', expectedCommit: commitA, decidedAt: 'x' }));
  writeFileSync(join(stateDir, stateFiles.paused), 'not json');
  const result = consumePendingActions(stateDir);
  assert.equal(result.invalid.length, 4);
  assert.ok(result.paused, 'a malformed pause file keeps the engine paused');
  assert.ok(existsSync(join(stateDir, stateFiles.retryRequests, 'broken.json')), 'malformed files are left for inspection');
  assert.ok(existsSync(join(stateDir, stateFiles.approvals, 'mismatch.json')));
  assert.deepEqual(readdirSync(join(stateDir, stateFiles.retryRequests)).filter(name => name.endsWith('.claimed')), []);
}

function checkBoundaries(root: string): void {
  assert.throws(() => pauseEngine(join(root, 'missing')), /does not exist/);
  const stateDir = join(root, 'symlinked');
  mkdirSync(stateDir);
  mkdirSync(join(root, 'elsewhere'));
  symlinkSync(join(root, 'elsewhere'), join(stateDir, stateFiles.retryRequests));
  assert.throws(() => requestGoalRetry(stateDir, 'fix-login'), /directory/);
  assert.deepEqual(readdirSync(join(root, 'elsewhere')), [], 'no write follows a planted symlink');
}

export function validateActionsFixture(): void {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-actions-'));
  try {
    for (const [name, check] of [['pause', checkPauseDrain], ['retry', checkRetryAndDismiss], ['approvals', checkApprovals], ['invalid', checkInvalidFiles]] as const) {
      const stateDir = join(root, name);
      mkdirSync(stateDir);
      check(stateDir);
    }
    checkBoundaries(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  validateActionsFixture();
  console.log('PASS native actions');
}
