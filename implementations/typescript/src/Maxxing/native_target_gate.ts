import { lstatSync, mkdirSync, readdirSync, symlinkSync, type Stats } from 'node:fs';
import { posix } from 'node:path';
import { runCommand, type CommandOptions, type CommandResult } from './native_command.ts';
import type { TargetDependency, TargetSettings } from './native_target.ts';

type TargetGateFilesystem = {
  lstat(path: string): Pick<Stats, 'isDirectory'> | undefined;
  mkdir(path: string): void;
  readdir(path: string): readonly string[];
  symlink(from: string, path: string): void;
};

const filesystem: TargetGateFilesystem = {
  lstat: path => lstatSync(path, { throwIfNoEntry: false }),
  mkdir: mkdirSync,
  readdir: readdirSync,
  symlink: symlinkSync,
};

export type TargetGateOptions = {
  settings: TargetSettings;
  snapshotDir: string;
  tempDir: string;
  storeDir: string;
  stateDir: string;
  timeoutMs: number;
  maxOutputBytes: number;
  runner?: typeof runCommand;
  filesystem?: TargetGateFilesystem;
};

export type TargetGateReceipt = {
  command: readonly string[];
  termination: CommandResult['termination'];
  code: CommandResult['code'];
  stdout: Buffer;
  stderr: Buffer;
};

function quote(dir: string): string {
  return `"${dir.replace(/[\\"]/g, '\\$&')}"`;
}

type TargetDependencyPlan = TargetDependency & { links(): readonly TargetDependency[] };

export function planTargetDependencyLinks(
  snapshot: string,
  dependencies: readonly TargetDependency[],
  fs: Pick<TargetGateFilesystem, 'readdir'> = filesystem,
): readonly TargetDependencyPlan[] {
  const root = posix.resolve(snapshot);
  return dependencies.map(({ path, from }) => {
    if (posix.relative(root, from).split('/')[0] !== '..') {
      throw new Error(`Target dependency source is inside snapshot: ${from}`);
    }
    const destination = posix.resolve(root, path);
    const relative = posix.relative(root, destination);
    if (relative === '' || relative.split('/')[0] === '..') {
      throw new Error(`Target dependency link is not below snapshot: ${path}`);
    }
    return {
      path: destination,
      from,
      // Read the source only after the destination has been checked.
      links: () => fs.readdir(from)
        .filter(name => !name.startsWith('.vite-temp') && !name.startsWith('.cache'))
        .map(name => ({ path: posix.join(destination, name), from: posix.join(from, name) })),
    };
  });
}

export function targetDependencyPolicy(dependencies: readonly TargetDependency[]): string {
  return dependencies.map(({ from }) => `(allow file-read* (subpath ${quote(from)}))`).join('\n');
}

function linkTargetDependencies(options: TargetGateOptions): void {
  const { snapshotDir, filesystem: fs = filesystem } = options;
  for (const { path, links } of planTargetDependencyLinks(snapshotDir, options.settings.dependencies ?? [], fs)) {
    const parents = posix.relative(snapshotDir, path).split('/').slice(0, -1);
    let parent = posix.resolve(snapshotDir);
    for (const segment of parents) {
      parent = posix.join(parent, segment);
      const entry = fs.lstat(parent);
      if (!entry) fs.mkdir(parent);
      else if (!entry.isDirectory()) throw new Error(`Target dependency parent is not a directory: ${parent}`);
    }
    if (fs.lstat(path)) throw new Error(`Target dependency link path is occupied: ${path}`);
    const entries = links();
    fs.mkdir(path);
    for (const entry of entries) fs.symlink(entry.from, entry.path);
  }
}

export function buildTargetGatePolicy(snapshotDir: string, tempDir: string, storeDir: string, stateDir: string): string {
  return [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-write*)',
    `(allow file-write* (subpath ${quote(snapshotDir)}) (subpath ${quote(tempDir)}))`,
    `(deny file-read* (subpath ${quote(storeDir)}) (subpath ${quote(stateDir)}))`,
  ].join('\n');
}

export function buildTargetGateInvocation(command: readonly string[], options: TargetGateOptions): {
  argv: readonly string[];
  commandOptions: CommandOptions;
  runner: typeof runCommand;
} {
  const { snapshotDir, tempDir, storeDir, stateDir, timeoutMs, maxOutputBytes } = options;
  const [program, ...args] = command;
  const executable = program.includes('/') && !posix.isAbsolute(program) ? posix.resolve(snapshotDir, program) : program;
  const basePolicy = buildTargetGatePolicy(snapshotDir, tempDir, storeDir, stateDir);
  const dependencyPolicy = targetDependencyPolicy(options.settings.dependencies ?? []);
  const policy = dependencyPolicy ? `${basePolicy}\n${dependencyPolicy}` : basePolicy;
  return {
    argv: ['/usr/bin/sandbox-exec', '-p', policy, executable, ...args],
    commandOptions: {
      cwd: snapshotDir,
      env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', PWD: snapshotDir, TMPDIR: tempDir },
      timeoutMs,
      maxOutputBytes,
    },
    runner: options.runner ?? runCommand,
  };
}

export async function runTargetGate(options: TargetGateOptions): Promise<TargetGateReceipt[]> {
  linkTargetDependencies(options);
  const receipts: TargetGateReceipt[] = [];
  for (const phase of ['checks', 'health'] as const) {
    for (const command of options.settings[phase]) {
      const { argv, commandOptions, runner } = buildTargetGateInvocation(command, options);
      const { termination, code, stdout, stderr } = await runner(argv, commandOptions);
      receipts.push({ command, termination, code, stdout, stderr });
      if (termination !== 'exit' || code !== 0) return receipts;
    }
  }
  return receipts;
}
