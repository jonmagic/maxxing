import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectProject, formatInitResult, initRepository } from './native_init.ts';
import { loadMarkdownGoals } from './native_markdown_goals.ts';
import { loadSteering } from './native_steering.ts';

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
