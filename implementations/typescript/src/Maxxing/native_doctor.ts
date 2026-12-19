import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export type DoctorStatus = 'pass' | 'warn' | 'fail';
export type DoctorCheck = Readonly<{ name: string; status: DoctorStatus; detail: string }>;
export type DoctorResult = Readonly<{ ok: boolean; checks: DoctorCheck[] }>;
export type DoctorProbes = Readonly<{
  platform: string;
  execPath: string;
  exists: (path: string) => boolean;
  which: (name: string) => string | undefined;
  list: (path: string) => string[] | undefined;
}>;

const providers = ['copilot', 'codex', 'claude'];
const rootRequired = ['HEAD', 'config', 'objects', 'refs'];
const rootAllowed = new Set([...rootRequired, 'description', 'packed-refs', 'hooks', 'info', 'remotes', 'branches']);
const shimDirectories = ['/mise/shims/', '/.asdf/shims/'];

export function defaultProbes(): DoctorProbes {
  return {
    platform: process.platform,
    execPath: process.execPath,
    exists: path => existsSync(path),
    which: name => {
      for (const directory of (process.env.PATH ?? '').split(delimiter)) {
        if (!directory) continue;
        const candidate = join(directory, name);
        try {
          accessSync(candidate, constants.X_OK);
          return candidate;
        } catch {
          // keep searching
        }
      }
      return undefined;
    },
    list: path => {
      try {
        return readdirSync(path);
      } catch {
        return undefined;
      }
    },
  };
}

export function runDoctor(bareRepo?: string, probes: DoctorProbes = defaultProbes()): DoctorResult {
  const checks: DoctorCheck[] = [];
  const add = (name: string, status: DoctorStatus, detail: string): void => {
    checks.push({ name, status, detail });
  };
  const mac = probes.platform === 'darwin';

  if (mac && !probes.execPath.startsWith('/opt/homebrew/')) {
    add('node', 'warn', `${probes.execPath} is not under /opt/homebrew/; the native gate expects Homebrew Node`);
  } else {
    add('node', 'pass', probes.execPath);
  }

  if (mac) {
    if (probes.exists('/usr/bin/sandbox-exec')) add('sandbox-exec', 'pass', '/usr/bin/sandbox-exec');
    else add('sandbox-exec', 'fail', '/usr/bin/sandbox-exec is missing');
  }

  const git = probes.which('git');
  add('git', git ? 'pass' : 'fail', git ?? 'git not found on PATH');

  for (const name of providers) {
    const found = probes.which(name);
    if (!found) add(`provider:${name}`, 'warn', `${name} not found on PATH`);
    else if (shimDirectories.some(shim => found.includes(shim))) {
      add(`provider:${name}`, 'warn', `${found} is a version-manager shim and can break under an isolated HOME`);
    } else add(`provider:${name}`, 'pass', `found ${found}`);
  }

  if (bareRepo !== undefined) {
    if (!probes.exists(bareRepo)) add('bare-repo', 'fail', `${bareRepo} does not exist`);
    else {
      const missing = ['HEAD', 'refs/heads/main'].filter(part => !probes.exists(join(bareRepo, part)));
      if (missing.length) add('bare-repo', 'fail', `missing ${missing.join(', ')}`);
      else add('bare-repo', 'pass', 'bare layout with HEAD and refs/heads/main');
      const root = probes.list(bareRepo);
      if (!root) add('bare-repo-root', 'fail', 'top-level entries of the repository could not be listed');
      else {
        const names = new Set(root);
        const strays = root.filter(name => !rootAllowed.has(name));
        const absent = rootRequired.filter(name => !names.has(name));
        const problems: string[] = [];
        if (strays.length) {
          const unsafe = strays.filter(name => name !== 'FETCH_HEAD').length;
          const parts: string[] = [];
          if (strays.includes('FETCH_HEAD')) parts.push('FETCH_HEAD');
          if (unsafe) parts.push(`${unsafe} other entr${unsafe === 1 ? 'y' : 'ies'} (names withheld)`);
          problems.push(`unexpected top-level ${strays.length === 1 ? 'entry' : 'entries'}: ${parts.join(', ')}`);
        }
        if (absent.length) problems.push(`missing required entries: ${absent.join(', ')}`);
        if (problems.length) {
          add('bare-repo-root', 'fail', `${problems.join('; ')}. Inspect the repository and remove or restore these entries manually, or use a fresh dedicated bare repository; the native Git pin refuses this layout`);
        } else add('bare-repo-root', 'pass', 'top-level entries match the native Git layout');
      }
      const hooks = probes.list(join(bareRepo, 'hooks'));
      if (hooks?.length) add('bare-repo-hooks', 'fail', `hooks/ is not empty (${hooks.length} entries)`);
      const info = probes.list(join(bareRepo, 'objects', 'info'));
      if (info?.length) add('bare-repo-objects-info', 'warn', `objects/info is not empty (${info.length} entries)`);
    }
  }

  return { ok: checks.every(check => check.status !== 'fail'), checks };
}

export function formatDoctor(result: DoctorResult): string {
  const lines = result.checks.map(check => `${check.status.toUpperCase().padEnd(4)} ${check.name}: ${check.detail}`);
  lines.push(result.ok ? 'doctor: ok' : 'doctor: failed');
  return lines.join('\n');
}

export function formatDoctorJson(result: DoctorResult): string {
  return JSON.stringify(result, null, 2);
}

export type GuardrailStatus = 'pass' | 'fail';
export type GuardrailCheck = Readonly<{ name: string; status: GuardrailStatus; detail: string; findings: string[] }>;
export type GuardrailsReport = Readonly<{ ok: boolean; repo: string; filesScanned: number; checks: GuardrailCheck[] }>;

const guardrailSkipDirs = new Set(['.git', 'node_modules', '.build']);
const guardrailTextExtensions = /\.(md|ts|js|mjs|json|go|swift|svg|html|css|txt|yml|yaml|sh)$/i;
const guardrailMaxFileBytes = 512 * 1024;
const guardrailRequiredFiles = ['README.md', '.gitignore'];
const guardrailRules: readonly Readonly<{ name: string; pattern: RegExp; label: string }>[] = [
  { name: 'no-private-paths', pattern: new RegExp('/' + 'Users' + '/[A-Za-z0-9._-]+/'), label: 'local home path' },
  { name: 'no-secrets', pattern: new RegExp('(?:gh[pousr]_[A-Za-z0-9]{36,}|-----BEGIN [A-Z ]*PRIVATE ' + 'KEY-----|AKIA[0-9A-Z]{16})'), label: 'credential-like token' },
];

function collectGuardrailFiles(root: string, dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!guardrailSkipDirs.has(entry.name)) collectGuardrailFiles(root, full, out);
    } else if (entry.isFile() && guardrailTextExtensions.test(entry.name)) {
      out.push(full.slice(root.length + 1));
    }
  }
}

export function runGuardrails(repo = '.'): GuardrailsReport {
  let isDir = false;
  try { isDir = statSync(repo).isDirectory(); } catch { isDir = false; }
  if (!isDir) {
    return { ok: false, repo, filesScanned: 0, checks: [{ name: 'repo', status: 'fail', detail: 'repository directory not found', findings: [repo] }] };
  }
  const files: string[] = [];
  collectGuardrailFiles(repo, repo, files);
  const checks: GuardrailCheck[] = [];
  const missing = guardrailRequiredFiles.filter(file => !existsSync(join(repo, file)));
  checks.push({ name: 'required-files', status: missing.length ? 'fail' : 'pass', detail: missing.length ? `missing ${missing.length} required file(s)` : `found ${guardrailRequiredFiles.join(', ')}`, findings: missing });
  const contents = new Map<string, string>();
  for (const file of files) {
    try {
      if (statSync(join(repo, file)).size <= guardrailMaxFileBytes) contents.set(file, readFileSync(join(repo, file), 'utf8'));
    } catch { /* unreadable files are skipped */ }
  }
  for (const rule of guardrailRules) {
    const findings: string[] = [];
    for (const [file, text] of contents) {
      const index = text.split('\n').findIndex(line => rule.pattern.test(line));
      if (index >= 0) findings.push(`${file}:${index + 1}`);
    }
    checks.push({ name: rule.name, status: findings.length ? 'fail' : 'pass', detail: findings.length ? `${findings.length} file(s) contain a ${rule.label}` : `no ${rule.label} found`, findings });
  }
  return { ok: checks.every(check => check.status === 'pass'), repo, filesScanned: contents.size, checks };
}

export function formatGuardrails(report: GuardrailsReport): string {
  const lines = [`guardrails: scanned ${report.filesScanned} file(s) in ${report.repo}`];
  for (const check of report.checks) {
    lines.push(`${check.status.toUpperCase().padEnd(4)} ${check.name}: ${check.detail}`);
    for (const finding of check.findings) lines.push(`       - ${finding}`);
  }
  lines.push(report.ok ? 'guardrails: ok' : 'guardrails: failed');
  return lines.join('\n');
}

export function formatGuardrailsJson(report: GuardrailsReport): string {
  return JSON.stringify(report, null, 2);
}
