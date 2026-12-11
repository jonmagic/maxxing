import { accessSync, constants, existsSync, readdirSync } from 'node:fs';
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
