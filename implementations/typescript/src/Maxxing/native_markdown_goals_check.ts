import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readGoalSource } from './native_goal_source.ts';
import { splitLoopManifest } from './native_loop.ts';
import {
  formatCheckCommand, fromGoalContract, kebabCase, loadMarkdownGoals, markdownContractHash, parseCheckCommand,
  parseFrontmatter, parseMarkdownGoal, serializeMarkdownGoal, toGoalContract, toTargetGoal,
  validateProposedMarkdownGoals, writeMarkdownGoal,
} from './native_markdown_goals.ts';
import type { MarkdownGoalInput } from './native_markdown_goals.ts';
import { parseTargetGoal, parseTargetQueue } from './native_target_manifest.ts';

const sample = `---
priority: 3
dependsOn: [setup, "docs"]
approval: human
hill: Fast Feedback
paths:
  - src/b.ts
  - src/a.ts # editable
contextPaths: [README.md]
checks:
  - "node --test test/a.test.js => ok"
metric: 'p50 under 2s'
network: false
---
# Speed Up Checks

Make the check suite faster without dropping coverage.
`;

function rewrite(text: string, from: string, to: string): string {
  assert.ok(text.includes(from), `fixture text is missing ${from}`);
  return text.replace(from, to);
}

function checkFrontmatterAndDefaults(): void {
  const { fields, body, hasFrontmatter } = parseFrontmatter("---\na: 'it''s'\nb: \"x\\ny\"\nc: [1, two]\nd:\n  - e\nf: ~\ng: true\n---\nBody\n");
  assert.equal(hasFrontmatter, true);
  assert.deepEqual({ ...fields }, { a: "it's", b: 'x\ny', c: [1, 'two'], d: ['e'], f: null, g: true });
  assert.equal(body, 'Body\n');
  assert.equal(kebabCase('Add_Thing Now!'), 'add-thing-now');

  const goal = parseMarkdownGoal(sample, 'Speed_Up Checks.md');
  assert.equal(goal.id, 'speed-up-checks');
  assert.equal(goal.title, 'Speed Up Checks');
  assert.equal(goal.priority, 3);
  assert.deepEqual(goal.dependsOn, ['setup', 'docs']);
  assert.equal(goal.approval, 'human');
  assert.equal(goal.hill, 'Fast Feedback');
  assert.deepEqual(goal.paths, ['src/b.ts', 'src/a.ts']);
  assert.deepEqual(goal.contextPaths, ['README.md']);
  assert.equal(goal.metric, 'p50 under 2s');

  const bare = parseMarkdownGoal('# Tiny\n\nJust a body.\n', 'tiny.md');
  assert.equal(bare.id, 'tiny');
  assert.equal(bare.approval, 'auto');
  assert.equal(bare.priority, 0);
  assert.throws(() => parseMarkdownGoal('Just a body with no heading.\n', 'tiny.md'), /title/);

  for (const [text, pattern] of [
    ['---\nbogus: 1\n---\n# T\n', /unknown/i],
    ['---\nid: a\nid: b\n---\n# T\n', /duplicate/i],
    ['---\napproval: maybe\n---\n# T\n', /approval/i],
    ['---\npaths: [../escape.ts]\n---\n# T\n', /path/i],
    ['---\npriority: high\n---\n# T\n', /priority/i],
    ['---\nid: x\n# T\n', /frontmatter/i],
  ] as const) {
    assert.throws(() => parseMarkdownGoal(text, 'bad.md'), pattern, text);
  }
}

function checkContractHash(): void {
  const base = parseMarkdownGoal(sample, 'speed.md');
  const scheduling = [
    rewrite(sample, 'priority: 3', 'priority: 9'),
    rewrite(sample, 'dependsOn: [setup, "docs"]', 'dependsOn: [other]'),
    rewrite(sample, 'hill: Fast Feedback', 'hill: Something Else\nmaxAttempts: 7\ncategory: perf\nplan: later'),
    rewrite(sample, '  - src/b.ts\n  - src/a.ts # editable', '  - src/a.ts\n  - src/b.ts'),
    rewrite(sample, 'contextPaths: [README.md]', 'contextPaths: []'),
  ];
  for (const text of scheduling) assert.equal(parseMarkdownGoal(text, 'speed.md').contractHash, base.contractHash, text);
  const semantic = [
    rewrite(sample, 'without dropping coverage', 'while keeping coverage'),
    rewrite(sample, '=> ok', '=> fine'),
    rewrite(sample, 'approval: human', 'approval: auto'),
    rewrite(sample, "metric: 'p50 under 2s'", "metric: 'p50 under 1s'"),
    rewrite(sample, '  - src/a.ts # editable', '  - src/c.ts'),
  ];
  for (const text of semantic) assert.notEqual(parseMarkdownGoal(text, 'speed.md').contractHash, base.contractHash, text);
  assert.equal(markdownContractHash(base), base.contractHash);
  assert.match(base.contractHash, /^[0-9a-f]{64}$/);
}

function checkLoaderAndWriter(root: string): void {
  const goals = join(root, 'goals');
  mkdirSync(goals);
  writeFileSync(join(goals, 'speed.md'), sample);
  writeFileSync(join(goals, 'README.md'), '# Not a goal\n');
  writeFileSync(join(goals, 'broken.md'), '---\nbogus: 1\n---\n# Broken\n');
  writeFileSync(join(goals, 'dupe.md'), '---\nid: speed\n---\n# Again\n');
  writeFileSync(join(goals, 'kept.md'), '# Kept\n');
  writeFileSync(join(goals, 'notes.txt'), 'ignored');
  writeFileSync(join(root, 'outside.md'), '# Outside\n');
  symlinkSync(join(root, 'outside.md'), join(goals, 'linked.md'));
  const set = loadMarkdownGoals(goals);
  assert.deepEqual(set.goals.map(goal => goal.id), ['kept']);
  assert.deepEqual(set.invalid.map(entry => [entry.file, entry.id]), [['broken.md', 'broken'], ['dupe.md', 'speed'], ['linked.md', 'linked'], ['speed.md', 'speed']]);
  assert.match(set.invalid[1].error, /duplicate goal id speed in dupe.md, speed.md/);
  assert.match(set.invalid[2].error, /symlink/);
  assert.equal(set.entries.length, 5);
  rmSync(join(goals, 'dupe.md'));
  assert.deepEqual(loadMarkdownGoals(goals).goals.map(goal => goal.id), ['kept', 'speed']);
  assert.deepEqual(loadMarkdownGoals(join(root, 'missing')).entries, []);

  const input: MarkdownGoalInput = {
    id: 'write-me', title: 'Write: me # now', body: '# Write me\n\nDo the thing.', priority: 2, dependsOn: ['speed'],
    approval: 'human', network: true, maxAttempts: 4, hill: 'Fast Feedback', paths: ['src/x.ts'], contextPaths: ['README.md'],
    checks: ['node -e "console.log(1)" => 1'], metric: 'true', category: 'perf', plan: 'step one',
  };
  const path = writeMarkdownGoal(goals, input);
  const parsed = parseMarkdownGoal(readFileSync(path, 'utf8'), 'write-me.md');
  const { file: _file, contractHash: _hash, valid: _valid, ...fields } = parsed;
  assert.deepEqual(fields, { ...input, body: '# Write me\n\nDo the thing.' });
  assert.equal(parseMarkdownGoal(serializeMarkdownGoal(input), 'other.md').contractHash, parsed.contractHash);
  assert.throws(() => writeMarkdownGoal(goals, input), /already exists/);
  writeMarkdownGoal(goals, { ...input, priority: 5 }, { overwrite: true });
  assert.equal(parseMarkdownGoal(readFileSync(path, 'utf8'), 'write-me.md').priority, 5);
  for (const id of ['Write-Me', '../escape', 'a--b', '-a', 'a_b', '']) {
    assert.throws(() => writeMarkdownGoal(goals, { ...input, id }), /kebab-case/, id);
  }
  assert.throws(() => writeMarkdownGoal(`${goals}/../goals`, { ...input, id: 'other' }), /\.\./);
}

function checkProposals(): void {
  const existing = [{ id: 'base', dependsOn: [] }, { id: 'loop-a', dependsOn: ['loop-b'] }];
  const good = validateProposedMarkdownGoals([{ id: 'base', dependsOn: [] }], [
    { id: 'next-step', title: 'Next', body: 'Do it', dependsOn: ['base'] },
    { id: 'after-next', title: 'After', body: 'Then', dependsOn: ['next-step'] },
  ], { plannerAuthored: true });
  assert.equal(good.ok, true);
  assert.deepEqual(good.accepted.map(goal => goal.id), ['next-step', 'after-next']);

  const bad = validateProposedMarkdownGoals(existing, [
    { id: 'base', title: 'Overwrite', body: 'x' },
    { id: 'repair-thing', title: 'Reserved', body: 'x' },
    { id: 'improve-thing', title: 'Reserved', body: 'x' },
    { id: 'Bad_Id', title: 'Bad', body: 'x' },
    { id: 'orphan', title: 'Orphan', body: 'x', dependsOn: ['ghost'] },
    { id: 'loop-b', title: 'Loop', body: 'x', dependsOn: ['loop-a'] },
    { id: 'fine', title: 'Fine', body: 'x' },
  ], { plannerAuthored: true });
  assert.equal(bad.ok, false);
  const reasons = Object.fromEntries(bad.problems.map(problem => [problem.id, problem.reason]));
  assert.match(reasons.base, /already exists/);
  assert.match(reasons['repair-thing'], /reserved/);
  assert.match(reasons['improve-thing'], /reserved/);
  assert.match(reasons.Bad_Id, /kebab-case/);
  assert.match(reasons.orphan, /unknown dependencies: ghost/);
  assert.ok(bad.problems.some(problem => /dependency cycle: .*loop-a.*loop-b|dependency cycle: .*loop-b.*loop-a/.test(problem.reason)));
  assert.ok(bad.accepted.some(goal => goal.id === 'fine'));
  assert.equal(validateProposedMarkdownGoals([], [{ id: 'repair-thing', title: 'Human', body: 'x' }]).ok, true);
}

function checkConversions(): void {
  assert.deepEqual(parseCheckCommand(`node -e 'console.log("a b")' => a b`), { args: ['node', '-e', 'console.log("a b")'], expectedOutput: 'a b' });
  assert.deepEqual(parseCheckCommand('npm test'), { args: ['npm', 'test'], expectedOutput: '' });
  for (const check of [{ args: ['node', 'x y', '=>', "it's"], expectedOutput: 'out => more' }, { args: ['a'], expectedOutput: '' }]) {
    assert.deepEqual(parseCheckCommand(formatCheckCommand(check)), check);
  }
  assert.throws(() => parseCheckCommand('node "unterminated'), /quote/i);

  const goal = parseMarkdownGoal(sample, 'speed.md');
  const target = toTargetGoal(goal);
  assert.equal(target.ambitionId, 'fast-feedback');
  assert.deepEqual(target.editableFiles, ['src/b.ts', 'src/a.ts']);
  assert.deepEqual(target.checks, [{ args: ['node', '--test', 'test/a.test.js'], expectedOutput: 'ok' }]);
  const settings = { branch: 'main', editable: ['**'], protected: [], checks: [], health: [], landing: 'local' as const };
  assert.deepEqual(parseTargetGoal(JSON.parse(JSON.stringify(target)), settings), target);
  assert.equal(toTargetGoal(goal, { ambitionId: 'core' }).ambitionId, 'core');
  assert.equal(toGoalContract(goal, { language: 'typescript' }).language, 'typescript');
  assert.throws(() => toTargetGoal(parseMarkdownGoal('# No paths\n', 'empty.md')), /path/i);

  const back = fromGoalContract(target, { priority: 3, approval: 'human' });
  assert.equal(back.hill, 'fast-feedback');
  assert.deepEqual(back.checks, ['node --test test/a.test.js => ok']);
  assert.deepEqual(toTargetGoal(back), target);
}

function checkConfigRoutes(root: string): void {
  const repo = join(root, 'routes-repo');
  const dotMaxxing = join(repo, '.maxxing');
  const goalsDir = join(dotMaxxing, 'goals');
  const configPath = join(dotMaxxing, 'config.json');
  mkdirSync(goalsDir, { recursive: true });
  writeFileSync(join(goalsDir, 'one.md'), '---\npaths: [src/a.ts]\nchecks: ["true"]\n---\n# One\n\nUpdate file.\n');
  const settings = { branch: 'main', editable: ['**'], protected: [], checks: [], health: [], landing: 'local' as const };
  const defaults = {
    openAiCallsPerDay: 0,
    openAiBuilder: { provider: 'openai', model: 'gpt-5.3-codex', effort: 'low' },
    copilotBuilder: { provider: 'copilot', model: 'claude-sonnet-5.5', effort: 'low' },
    copilotReviewer: { provider: 'copilot', model: 'gpt-5.3-codex', effort: 'low' },
  };

  // Without .maxxing/config.json, exact built-in defaults apply.
  const withoutConfig = readGoalSource(goalsDir, readFileSync, true).input as Record<string, unknown>;
  assert.equal(withoutConfig.openAiCallsPerDay, defaults.openAiCallsPerDay);
  assert.deepEqual(withoutConfig.openAiBuilder, defaults.openAiBuilder);
  assert.deepEqual(withoutConfig.copilotBuilder, defaults.copilotBuilder);
  assert.deepEqual(withoutConfig.copilotReviewer, defaults.copilotReviewer);
  assert.equal(Object.hasOwn(withoutConfig, 'claudeBuilder'), false);

  // With .maxxing/config.json omitting routes, exact built-in defaults still apply.
  writeFileSync(configPath, JSON.stringify({ version: 1, landing: 'land' }));
  const withoutRoutes = readGoalSource(goalsDir, readFileSync, true).input as Record<string, unknown>;
  assert.deepEqual(withoutRoutes.openAiBuilder, defaults.openAiBuilder);
  assert.deepEqual(withoutRoutes.copilotBuilder, defaults.copilotBuilder);
  assert.deepEqual(withoutRoutes.copilotReviewer, defaults.copilotReviewer);
  assert.equal(Object.hasOwn(withoutRoutes, 'claudeBuilder'), false);

  // Partial override replaces only the configured routes.
  const partial = {
    copilotBuilder: { provider: 'copilot', model: 'gpt-5.4-codex', effort: 'medium' },
  };
  writeFileSync(configPath, JSON.stringify({ version: 1, routes: partial }));
  const partialSource = readGoalSource(goalsDir, readFileSync, true).input as Record<string, unknown>;
  assert.deepEqual(partialSource.openAiBuilder, defaults.openAiBuilder);
  assert.deepEqual(partialSource.copilotBuilder, partial.copilotBuilder);
  assert.deepEqual(partialSource.copilotReviewer, defaults.copilotReviewer);
  assert.equal(Object.hasOwn(partialSource, 'claudeBuilder'), false);

  // Full override supports all four optional routes and validates through parseTargetQueue.
  const full = {
    openAiBuilder: { provider: 'openai', model: 'gpt-5.4', effort: 'high' },
    copilotBuilder: { provider: 'copilot', model: 'claude-opus-4.6', effort: 'medium' },
    claudeBuilder: { provider: 'claude', model: 'claude-sonnet-5.5', effort: 'medium' },
    copilotReviewer: { provider: 'copilot', model: 'gpt-5.4-codex', effort: 'high' },
  };
  writeFileSync(configPath, JSON.stringify({ version: 1, routes: full }));
  const fullSource = readGoalSource(goalsDir, readFileSync, true).input;
  const parsedQueue = parseTargetQueue(Buffer.from(JSON.stringify(splitLoopManifest(fullSource).queue)), settings);
  assert.deepEqual(parsedQueue.openAiBuilder, full.openAiBuilder);
  assert.deepEqual(parsedQueue.copilotBuilder, full.copilotBuilder);
  assert.deepEqual(parsedQueue.claudeBuilder, full.claudeBuilder);
  assert.deepEqual(parsedQueue.copilotReviewer, full.copilotReviewer);

  // Invalid routes or identical Copilot builder/reviewer models are rejected.
  for (const routes of [
    { unknownRoute: full.copilotBuilder },
    { copilotBuilder: { provider: 'openai', model: 'gpt-5.4', effort: 'low' } },
    { copilotReviewer: { provider: 'copilot', model: 'gpt-5.4' } },
    { copilotBuilder: full.copilotReviewer, copilotReviewer: full.copilotReviewer },
  ]) {
    writeFileSync(configPath, JSON.stringify({ version: 1, routes }));
    assert.throws(() => readGoalSource(goalsDir, readFileSync, true), /Invalid native contract/, JSON.stringify(routes));
  }
}

export function validateMarkdownGoalsFixture(): void {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-markdown-goals-'));
  try {
    checkFrontmatterAndDefaults();
    checkContractHash();
    checkLoaderAndWriter(root);
    checkProposals();
    checkConversions();
    checkConfigRoutes(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  validateMarkdownGoalsFixture();
  console.log('PASS native markdown goals');
}
