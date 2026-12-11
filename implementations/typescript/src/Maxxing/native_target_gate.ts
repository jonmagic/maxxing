import { lstatSync, mkdirSync, type Stats } from 'node:fs';
import { posix } from 'node:path';
import { runCommand, type CommandOptions, type CommandResult } from './native_command.ts';
import type { TargetDependency, TargetSettings } from './native_target.ts';

type TargetGateFilesystem = {
  lstat(path: string): Pick<Stats, 'isDirectory'> | undefined;
  mkdir(path: string): void;
};

const filesystem: TargetGateFilesystem = {
  lstat: path => lstatSync(path, { throwIfNoEntry: false }),
  mkdir: mkdirSync,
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

function planTargetDependencyCopies(
  snapshot: string,
  dependencies: readonly TargetDependency[],
): readonly TargetDependency[] {
  const root = posix.resolve(snapshot);
  return dependencies.map(({ path, from }) => {
    if (posix.relative(root, from).split('/')[0] !== '..') {
      throw new Error(`Target dependency source is inside snapshot: ${from}`);
    }
    const destination = posix.resolve(root, path);
    const relative = posix.relative(root, destination);
    if (relative === '' || relative.split('/')[0] === '..') {
      throw new Error(`Target dependency copy is not below snapshot: ${path}`);
    }
    return { path: destination, from };
  });
}

function targetCommandOptions({ snapshotDir, tempDir, timeoutMs, maxOutputBytes }: TargetGateOptions): CommandOptions {
  return {
    cwd: snapshotDir,
    env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', PWD: snapshotDir, TMPDIR: tempDir, OPENSSL_CONF: '/dev/null' },
    timeoutMs,
    maxOutputBytes,
  };
}

async function copyTargetDependencies(options: TargetGateOptions): Promise<void> {
  const { snapshotDir, filesystem: fs = filesystem, runner = runCommand } = options;
  for (const { path, from } of planTargetDependencyCopies(snapshotDir, options.settings.dependencies ?? [])) {
    const parents = posix.relative(snapshotDir, path).split('/').slice(0, -1);
    let parent = posix.resolve(snapshotDir);
    for (const segment of parents) {
      parent = posix.join(parent, segment);
      const entry = fs.lstat(parent);
      if (!entry) fs.mkdir(parent);
      else if (!entry.isDirectory()) throw new Error(`Target dependency parent is not a directory: ${parent}`);
    }
    if (fs.lstat(path)) throw new Error(`Target dependency copy path is occupied: ${path}`);

    const failure = `Target dependency copy failed: ${from} -> ${path}`;
    let result: CommandResult;
    try {
      result = await runner(['/bin/cp', '-c', '-R', from, path], targetCommandOptions(options));
    } catch (cause) {
      throw new Error(failure, { cause });
    }
    if (result.termination !== 'exit' || result.code !== 0) {
      throw new Error(`${failure} (${result.termination}, code ${result.code})`);
    }
  }
}

export function buildTargetGatePolicy(snapshotDir: string, tempDir: string, storeDir: string, stateDir: string): string {
  return [
    '(version 1)',
    '(deny default)',
    '(deny network*)',
    '(allow sysctl-read process-exec process-fork file-read-metadata)',
    `(allow file-read* (literal "/") (subpath ${quote(snapshotDir)}) (subpath ${quote(tempDir)}) ` +
      '(subpath "/usr/bin") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/bin") ' +
      '(subpath "/System/Library") (subpath "/opt/homebrew/Cellar") (literal "/dev/null") (literal "/dev/urandom"))',
    '(deny file-write*)',
    `(allow file-write* (subpath ${quote(snapshotDir)}) (subpath ${quote(tempDir)}) (literal "/dev/null"))`,
    `(deny file-read* (subpath ${quote(storeDir)}) (subpath ${quote(stateDir)}))`,
  ].join('\n');
}

export function buildTargetGateInvocation(command: readonly string[], options: TargetGateOptions): {
  argv: readonly string[];
  commandOptions: CommandOptions;
  runner: typeof runCommand;
} {
  const { snapshotDir, tempDir, storeDir, stateDir } = options;
  const [program, ...args] = command;
  const executable = program.includes('/') && !posix.isAbsolute(program) ? posix.resolve(snapshotDir, program) : program;
  const policy = buildTargetGatePolicy(snapshotDir, tempDir, storeDir, stateDir);
  return {
    argv: ['/usr/bin/sandbox-exec', '-p', policy, executable, ...args],
    commandOptions: targetCommandOptions(options),
    runner: options.runner ?? runCommand,
  };
}

export async function runTargetGate(options: TargetGateOptions): Promise<TargetGateReceipt[]> {
  await copyTargetDependencies(options);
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
