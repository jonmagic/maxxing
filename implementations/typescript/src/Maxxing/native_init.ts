import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { serializeMarkdownGoal } from './native_markdown_goals.ts';
import { hasCode, isRecord } from './native_operator_state.ts';

export type Toolchain = 'node' | 'dotnet' | 'go' | 'swift' | 'ruby' | 'python';
export type DetectedProject = Readonly<{ toolchains: readonly Toolchain[]; checks: readonly string[] }>;
export type InitOptions = Readonly<{ example?: boolean; ambition?: string }>;
export type InitResult = Readonly<{
  created: readonly string[];
  skipped: readonly string[];
  updated: readonly string[];
  toolchains: readonly Toolchain[];
  checks: readonly string[];
}>;

const maxManifestBytes = 256 * 1024;
const exampleGoalFile = '.maxxing/goals/example-readme-section.md';

function present(root: string, name: string): boolean {
  return lstatSync(join(root, name), { throwIfNoEntry: false })?.isFile() === true;
}

function directory(root: string, name: string): boolean {
  return lstatSync(join(root, name), { throwIfNoEntry: false })?.isDirectory() === true;
}

function smallText(root: string, name: string): string | undefined {
  const info = lstatSync(join(root, name), { throwIfNoEntry: false });
  if (!info?.isFile() || info.size > maxManifestBytes) return undefined;
  return readFileSync(join(root, name), 'utf8');
}

function nodePackageManager(root: string): string {
  if (present(root, 'bun.lockb') || present(root, 'bun.lock')) return 'bun';
  if (present(root, 'pnpm-lock.yaml')) return 'pnpm';
  if (present(root, 'yarn.lock')) return 'yarn';
  return 'npm';
}

// Detects checks from files that are present. Manifests are read as data only; no project code or script runs.
export function detectProject(root: string): DetectedProject {
  const toolchains: Toolchain[] = [];
  const checks: string[] = [];
  const packageText = smallText(root, 'package.json');
  if (packageText !== undefined) {
    toolchains.push('node');
    let scripts: Record<string, unknown> = {};
    try {
      const manifest: unknown = JSON.parse(packageText);
      if (isRecord(manifest) && isRecord(manifest.scripts)) scripts = manifest.scripts;
    } catch {
      scripts = {};
    }
    const manager = nodePackageManager(root);
    for (const name of ['lint', 'typecheck', 'test']) {
      const script = scripts[name];
      if (typeof script !== 'string' || !script.trim() || /no test specified/.test(script)) continue;
      checks.push(name === 'test' && manager !== 'yarn' && manager !== 'bun' ? `${manager} test` : `${manager} run ${name}`);
    }
  }
  const names = readdirSync(root);
  const nestedProject = directory(root, 'src') && readdirSync(join(root, 'src')).slice(0, 64)
    .some(name => directory(join(root, 'src'), name) && readdirSync(join(root, 'src', name)).some(file => /\.csproj$/i.test(file)));
  if (names.some(name => /\.(csproj|sln|slnx)$/i.test(name)) || nestedProject) {
    toolchains.push('dotnet');
    checks.push('dotnet build', 'dotnet test');
  }
  if (present(root, 'go.mod')) {
    toolchains.push('go');
    checks.push('go test ./...');
  }
  if (present(root, 'Package.swift')) {
    toolchains.push('swift');
    checks.push('swift test');
  }
  if (present(root, 'Gemfile')) {
    toolchains.push('ruby');
    if (directory(root, 'spec')) checks.push('bundle exec rspec');
    else if (present(root, 'Rakefile')) checks.push('bundle exec rake test');
  }
  const pyproject = smallText(root, 'pyproject.toml');
  if (pyproject !== undefined) {
    toolchains.push('python');
    if (/\bpytest\b/.test(pyproject) || directory(root, 'tests')) checks.push('python -m pytest');
  }
  return Object.freeze({ toolchains: Object.freeze(toolchains), checks: Object.freeze(checks) });
}

function writeNew(root: string, path: string, text: string, created: string[], skipped: string[]): void {
  let fd: number;
  try {
    fd = openSync(join(root, path), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  } catch (error) {
    if (hasCode(error, 'EEXIST')) {
      skipped.push(path);
      return;
    }
    throw error;
  }
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  created.push(path);
}

// Creates one directory level at a time and refuses symlinks, so init never writes outside the target repository.
function ensureDirectory(root: string, path: string, mode = 0o755): void {
  const absolute = join(root, path);
  const info = lstatSync(absolute, { throwIfNoEntry: false });
  if (info?.isSymbolicLink()) throw new Error(`Refusing to initialize through symlinked directory ${path}`);
  if (info && !info.isDirectory()) throw new Error(`Expected ${path} to be a directory`);
  if (!info) mkdirSync(absolute, { mode });
}

const ambitionTemplate = (ambition?: string): string => `# Ambition

${ambition?.trim() || 'Describe what this project should become. The planner reads this file to pick the next goals.'}
`;

const constraintsTemplate = `# Constraints

- Keep changes small, focused, and covered by the existing checks.
- Do not add dependencies without a goal that asks for them.
- Changes to steering files (.maxxing/config.json, .maxxing/*.md, AGENTS.md) need operator approval.
`;

// The example's check prints nothing on success, so its expected stdout is empty and it passes on any platform with grep.
function exampleGoal(): string {
  return serializeMarkdownGoal({
    id: 'example-readme-section',
    title: 'Add a getting started section to the README',
    body: '# Add a getting started section to the README\n\nExplain how to install, run, and test the project in a short section near the top of README.md.',
    paths: ['README.md'],
    checks: ['grep -qi "^## getting started" README.md'],
  });
}

// Bootstraps Maxxing steering files in a repository. Existing files are never overwritten.
export function initRepository(targetDir: string, options: InitOptions = {}): InitResult {
  const info = lstatSync(targetDir, { throwIfNoEntry: false });
  if (!info?.isDirectory()) throw new Error(`Target is not a directory: ${targetDir}`);
  const detected = detectProject(targetDir);
  const created: string[] = [];
  const skipped: string[] = [];
  const updated: string[] = [];
  const gitignore = lstatSync(join(targetDir, '.gitignore'), { throwIfNoEntry: false });
  if (gitignore && !gitignore.isFile()) throw new Error('.gitignore is not a regular file');
  ensureDirectory(targetDir, '.maxxing');
  ensureDirectory(targetDir, '.maxxing/goals');
  ensureDirectory(targetDir, '.maxxing/state', 0o700);
  const config = { version: 1, goalsDir: '.maxxing/goals', landing: 'land' };
  writeNew(targetDir, '.maxxing/config.json', `${JSON.stringify(config, null, 2)}\n`, created, skipped);
  writeNew(targetDir, '.maxxing/ambition.md', ambitionTemplate(options.ambition), created, skipped);
  writeNew(targetDir, '.maxxing/hills.md', '# Hills\n\nList the outcomes that would move the project toward its ambition.\n', created, skipped);
  writeNew(targetDir, '.maxxing/constraints.md', constraintsTemplate, created, skipped);
  if (options.example) writeNew(targetDir, exampleGoalFile, exampleGoal(), created, skipped);
  else writeNew(targetDir, '.maxxing/goals/.gitkeep', '', created, skipped);
  appendGitignore(targetDir, created, updated);
  return Object.freeze({
    created: Object.freeze(created), skipped: Object.freeze(skipped), updated: Object.freeze(updated),
    toolchains: detected.toolchains, checks: detected.checks,
  });
}

function appendGitignore(root: string, created: string[], updated: string[]): void {
  const path = join(root, '.gitignore');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new Error('.gitignore is not a regular file');
  if (!info) {
    writeNew(root, '.gitignore', '/.maxxing/state/\n', created, []);
    return;
  }
  const text = readFileSync(path, 'utf8');
  if (text.split(/\r?\n/).includes('/.maxxing/state/')) return;
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    writeSync(fd, `${text.length && !text.endsWith('\n') ? '\n' : ''}/.maxxing/state/\n`);
  } finally {
    closeSync(fd);
  }
  updated.push('.gitignore');
}

export function formatInitResult(result: InitResult): string {
  const lines = [
    `Detected: ${result.toolchains.length ? result.toolchains.join(', ') : 'no known toolchain'}`,
    `Suggested checks (add to goal frontmatter): ${result.checks.length ? result.checks.join('; ') : 'none detected (add checks: to each goal file)'}`,
  ];
  for (const path of result.created) lines.push(`created ${path}`);
  for (const path of result.updated) lines.push(`updated ${path}`);
  for (const path of result.skipped) lines.push(`skipped ${path} (already exists)`);
  return lines.join('\n');
}
