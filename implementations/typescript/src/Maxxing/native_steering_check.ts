import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPlannerSteeringBlock, buildWorkerSteeringBlock, defaultProtectedPaths, hillSection, isProtectedPath, loadSteering,
  parseSteeringConfig, resolveLandingMode, resolveRepoPath,
} from './native_steering.ts';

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
