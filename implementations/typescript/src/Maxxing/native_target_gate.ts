import { posix } from 'node:path';
import { runCommand, type CommandOptions, type CommandResult } from './native_command.ts';
import type { TargetSettings } from './native_target.ts';

export type TargetGateOptions = {
  settings: TargetSettings;
  snapshotDir: string;
  tempDir: string;
  storeDir: string;
  stateDir: string;
  timeoutMs: number;
  maxOutputBytes: number;
  runner?: typeof runCommand;
};

export type TargetGateReceipt = {
  command: readonly string[];
  termination: CommandResult['termination'];
  code: CommandResult['code'];
  stdout: Buffer;
  stderr: Buffer;
};

export function buildTargetGatePolicy(snapshotDir: string, tempDir: string, storeDir: string, stateDir: string): string {
  const quote = (dir: string) => `"${dir.replace(/[\\"]/g, '\\$&')}"`;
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
  return {
    argv: ['/usr/bin/sandbox-exec', '-p', buildTargetGatePolicy(snapshotDir, tempDir, storeDir, stateDir), executable, ...args],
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
