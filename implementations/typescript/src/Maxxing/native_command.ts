import assert from 'node:assert/strict';
import { constants as bufferConstants } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { types } from 'node:util';

export type CommandOptions = {
  cwd: string;
  env: Record<string, string>;
  stdin?: Buffer;
  timeoutMs: number;
  silenceTimeoutMs?: number;
  progress?: WorkspaceProgress;
  maxOutputBytes: number;
  ownedGroup?: boolean;
  extraFds?: number[];
};

export type CommandResult = {
  stdout: Buffer;
  stderr: Buffer;
  code: number | null;
  signal: NodeJS.Signals | null;
  termination: 'exit' | 'signal' | 'timeout' | 'output_limit' | 'hung' | 'livelock';
};

type WorkspaceProgress = Readonly<{
  fingerprint: () => Promise<string>;
  intervalMs: number;
  windowMs: number;
}>;

// Single guard for JSON-contract output: exactly one non-empty root JSON value.
export function singleRootJson(output: string): string {
  if (output.trim() === '') throw new Error('Invalid native contract: expected exactly one root JSON value, got empty output');
  try {
    JSON.parse(output);
  } catch {
    throw new Error('Invalid native contract: expected exactly one root JSON value');
  }
  return output;
}

function rejectProxy(value: unknown): void {
  if (types.isProxy(value)) throw new TypeError('Command arguments cannot be proxies');
}

function ownValue(object: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, 'value')) throw new TypeError('Command arguments cannot use accessors');
  return descriptor.value;
}

function record(value: unknown): object {
  rejectProxy(value);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected a command record');
  }
  return value;
}

function copyArray<T>(value: unknown, limit: number, parse: (item: unknown) => T): T[] {
  rejectProxy(value);
  if (!Array.isArray(value) || value.length > limit) throw new TypeError('Invalid command array');
  const copy: T[] = [];
  for (let i = 0; i < value.length; i++) copy.push(parse(ownValue(value, i)));
  return copy;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new TypeError('Invalid command string');
  return value;
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError('Invalid command integer');
  }
  return value;
}

function snapshot(argv: readonly string[], options: CommandOptions) {
  const args = copyArray(argv, 0xffffffff, text);
  if (!args[0]) throw new TypeError('Expected a command executable');
  const source = record(options);
  const cwd = text(ownValue(source, 'cwd'));
  if (!cwd) throw new TypeError('Expected a command working directory');
  const sourceEnv = record(ownValue(source, 'env'));
  const env: Record<string, string> = Object.create(null);
  for (const key of Reflect.ownKeys(sourceEnv)) {
    const name = text(key);
    if (!name || name.includes('=')) throw new TypeError('Invalid environment name');
    env[name] = text(ownValue(sourceEnv, key));
  }
  if (!Object.hasOwn(env, 'NODE_V8_COVERAGE')) {
    // Node tests presence before forwarding coverage, then enumerates the environment.
    Object.defineProperty(env, 'NODE_V8_COVERAGE', { value: undefined });
  }
  const input = ownValue(source, 'stdin');
  rejectProxy(input);
  let stdin: Buffer | undefined;
  if (input !== undefined) {
    if (!types.isUint8Array(input) || !Buffer.isBuffer(input)) throw new TypeError('Expected a stdin Buffer');
    stdin = Buffer.from(new Uint8Array(input));
  }
  const timeoutMs = integer(ownValue(source, 'timeoutMs'), 1, Number.MAX_SAFE_INTEGER);
  const maxOutputBytes = integer(ownValue(source, 'maxOutputBytes'), 0, Math.min(bufferConstants.MAX_LENGTH, Number.MAX_SAFE_INTEGER));
  const ownedGroup = ownValue(source, 'ownedGroup');
  if (ownedGroup !== undefined && typeof ownedGroup !== 'boolean') throw new TypeError('Invalid ownedGroup');
  const fds = ownValue(source, 'extraFds');
  const extraFds = fds === undefined ? [] : copyArray(fds, 16, fd => integer(fd, 0, 0x7fffffff));
  const silence = ownValue(source, 'silenceTimeoutMs');
  const silenceTimeoutMs = silence === undefined ? undefined : integer(silence, 1, 0x7fffffff);
  const rawProgress = ownValue(source, 'progress');
  let progress: WorkspaceProgress | undefined;
  if (rawProgress !== undefined) {
    const config = record(rawProgress);
    const fingerprint = ownValue(config, 'fingerprint');
    if (typeof fingerprint !== 'function' || types.isProxy(fingerprint)) throw new TypeError('Invalid progress fingerprint');
    const intervalMs = integer(ownValue(config, 'intervalMs'), 1, 0x7fffffff);
    progress = { fingerprint, intervalMs, windowMs: integer(ownValue(config, 'windowMs'), intervalMs, 0x7fffffff) };
  }
  return { args, cwd, env, stdin, timeoutMs, maxOutputBytes, ownedGroup: ownedGroup ?? true, extraFds, silenceTimeoutMs, progress };
}

function requireDarwin(platform: string): void {
  if (platform !== 'darwin') throw new Error('Native commands are supported only on macOS');
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function signalTarget(target: number, signal: 'SIGKILL' | 0): void {
  for (;;) {
    try {
      process.kill(target, signal);
      return;
    } catch (error) {
      if (!hasCode(error, 'EINTR')) throw error;
      if (signal === 0) return; // An interrupted probe does not establish absence.
    }
  }
}

async function confirmGroupGone(
  probe: () => void,
  now: () => number = () => performance.now(),
  wait: (ms: number) => Promise<unknown> = sleep,
  graceMs = 1000,
): Promise<void> {
  const deadline = now() + graceMs;
  let denied: unknown;
  while (now() < deadline) {
    try {
      probe();
    } catch (error) {
      if (hasCode(error, 'ESRCH')) {
        if (now() < deadline) return;
        break;
      }
      if (!hasCode(error, 'EPERM')) throw error;
      // A denied signal-0 probe does not establish absence; keep waiting for ESRCH.
      denied = error;
    }
    const remaining = deadline - now();
    if (remaining > 0) await wait(Math.min(10, remaining));
  }
  if (denied) throw new Error('Could not confirm owned process group cleanup within grace period (kill EPERM)', { cause: denied });
  throw new Error('Could not confirm owned process group cleanup within grace period');
}

// The command never inherits the owner's control or receipt pipes. The guard
// stays outside any sandbox applied by the command.
const watchdog = `
  import { spawn } from 'node:child_process';
  import { writeSync } from 'node:fs';
  import { performance } from 'node:perf_hooks';
  import { createInterface } from 'node:readline';
  const deadline = performance.now() + Number(process.argv[1]);
  const kill = () => {
    for (;;) {
      try { process.kill(-process.pid, 'SIGKILL'); return; }
      catch (error) { if (error.code !== 'EINTR') throw error; }
    }
  };
  const tick = () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) kill();
    else setTimeout(tick, Math.min(0x7fffffff, Math.ceil(remaining)));
  };
  const finish = result => {
    try { writeSync(3, JSON.stringify(result)); } finally { kill(); }
  };
  tick();
  process.stdin.on('end', kill).on('error', kill);
  createInterface({ input: process.stdin, terminal: false }).once('line', line => {
    try {
      const { args, env, fds } = JSON.parse(line);
      // Suppress Node's implicit inheritance from the guard.
      if (!Object.hasOwn(env, 'NODE_V8_COVERAGE')) Object.defineProperty(env, 'NODE_V8_COVERAGE', { value: undefined });
      const child = spawn(args[0], args.slice(1), {
        env, stdio: [4, 1, 2, ...Array.from({ length: fds }, (_, index) => index + 5)],
      });
      child.once('error', error => finish({ error: error.code ?? 'UNKNOWN' }));
      child.once('exit', (code, signal) => finish({ code, signal }));
    } catch (error) { finish({ error: error.code ?? 'UNKNOWN' }); }
  });
`;

export class CommandStalledError extends Error {
  readonly category: 'hung' | 'livelock' | 'timeout';

  constructor(category: CommandStalledError['category']) {
    super(`Native command ${category}`);
    this.category = category;
  }
}

const fingerprintFailures = new WeakMap<Error, string>();

export function workspaceProgress(cwd: string, git: string, env: Record<string, string>,
  windowMs: number, intervalMs = Math.min(windowMs, 5000)): WorkspaceProgress {
  return {
    intervalMs, windowMs,
    async fingerprint() {
      const hash = createHash('sha256');
      for (const args of [
        ['rev-parse', 'HEAD'],
        ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
        ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--'],
      ]) {
        const result = await runCommand([git, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
          cwd, env, timeoutMs: 5000, maxOutputBytes: 8 * 1024 * 1024,
        });
        if (result.termination !== 'exit' || result.code !== 0) {
          const failed = new Error('Could not fingerprint workspace Git state');
          const operation = args[0] === 'rev-parse' || args[0] === 'status' || args[0] === 'diff' ? args[0] : undefined;
          const termination = result.termination === 'exit' || result.termination === 'signal'
            || result.termination === 'timeout' || result.termination === 'output_limit' ? result.termination : undefined;
          if (operation && termination) fingerprintFailures.set(failed, `${operation}: ${termination}`);
          throw failed;
        }
        hash.update(result.stdout).update('\0');
      }
      return hash.digest('hex');
    },
  };
}

export async function runCommand(argv: readonly string[], options: CommandOptions): Promise<CommandResult> {
  requireDarwin(process.platform);
  const { args, cwd, env, stdin, timeoutMs, maxOutputBytes, ownedGroup, extraFds, silenceTimeoutMs, progress } = snapshot(argv, options);
  const deadline = performance.now() + timeoutMs;
  const child = ownedGroup
    ? spawn(process.execPath, ['--no-addons', '--input-type=module', '--eval', watchdog, String(timeoutMs + 500)], {
        cwd, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, detached: true,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', ...extraFds],
      })
    : spawn(args[0], args.slice(1), { cwd, env, stdio: ['pipe', 'pipe', 'pipe', ...extraFds] });
  const pid = child.pid;
  const stdout = child.stdout!;
  const stderr = child.stderr!;
  const owner = child.stdin!;
  const input = ownedGroup ? child.stdio[4] as Writable : owner;
  const statusPipe = ownedGroup ? child.stdio[3] as Readable : undefined;

  return new Promise<CommandResult>((resolve, reject) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let used = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let progressTimer: ReturnType<typeof setTimeout> | undefined;
    let lastOutput = performance.now();
    let reason: Exclude<CommandResult['termination'], 'exit' | 'signal'> | undefined;
    let failure: Error | undefined;
    let killAttempted = false;
    let exited = false;
    let status = '';
    let previousFingerprint: string | undefined;
    let lastProgress = lastOutput;
    let outputSinceSample = 0;

    function kill(): void {
      if (killAttempted || pid === undefined || exited) return;
      killAttempted = true;
      try {
        signalTarget(ownedGroup ? -pid : pid, 'SIGKILL');
      } catch (error) {
        if (!hasCode(error, 'ESRCH')) {
          failure = new Error('Could not kill native command', { cause: error });
        }
      }
    }

    function closePipes(): void {
      input.destroy();
      owner.destroy();
      stdout.destroy();
      stderr.destroy();
    }

    function stop(why: NonNullable<typeof reason>): void {
      reason ??= why;
      kill();
      closePipes();
    }

    function tick(): void {
      const now = performance.now();
      const silenceDeadline = silenceTimeoutMs === undefined ? Infinity : lastOutput + silenceTimeoutMs;
      if (now >= deadline) stop('timeout');
      else if (now >= silenceDeadline) stop('hung');
      else timer = setTimeout(tick, Math.min(0x7fffffff, Math.ceil(Math.min(deadline, silenceDeadline) - now)));
    }

    async function sampleProgress(): Promise<void> {
      if (!progress || exited || reason || failure) return;
      try {
        const next = await progress.fingerprint();
        if (exited || reason || failure) return;
        const now = performance.now();
        if (previousFingerprint !== next) lastProgress = now;
        else if (outputSinceSample > 0 && now - lastProgress >= progress.windowMs) {
          stop('livelock');
          return;
        }
        outputSinceSample = 0;
        previousFingerprint = next;
        progressTimer = setTimeout(() => { void sampleProgress(); }, progress.intervalMs);
      } catch (error) {
        if (!exited && !reason) {
          const detail = error instanceof Error ? fingerprintFailures.get(error) : undefined;
          fail(new Error(detail ? `Workspace progress observation failed (git ${detail})` : 'Workspace progress observation failed', { cause: error }));
        }
      }
    }

    function collect(target: Buffer[], chunk: Buffer): void {
      if (reason || failure) return;
      if (performance.now() >= deadline) {
        stop('timeout');
        return;
      }
      lastOutput = performance.now();
      outputSinceSample += chunk.length;
      const length = Math.min(chunk.length, maxOutputBytes - used);
      if (length > 0) target.push(length === chunk.length ? chunk : Buffer.from(chunk.subarray(0, length)));
      used += length;
      if (length !== chunk.length) stop('output_limit');
    }

    function fail(error: Error): void {
      failure ??= error;
      kill();
      closePipes();
    }

    child.once('error', fail);
    child.once('exit', () => {
      exited = true;
      input.destroy();
      owner.destroy();
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(progressTimer);
      if (!reason && !status && performance.now() >= deadline) reason = 'timeout';
      exited = true;
      closePipes();
      void (async () => {
        if (ownedGroup && pid !== undefined) {
          try {
            await confirmGroupGone(() => signalTarget(-pid, 0));
          } catch (error) {
            if (failure) throw new AggregateError([failure, error], 'Native command and group cleanup failed');
            throw error;
          }
        }
        if (failure) throw failure;
        if (ownedGroup && !reason) {
          if (!status) throw new Error('Native command watchdog exited without a command receipt');
          const receipt = JSON.parse(status);
          if ('error' in receipt) throw Object.assign(new Error(`Could not spawn native command (${receipt.error})`), { code: receipt.error });
          ({ code, signal } = receipt);
        }
        return {
          stdout: Buffer.concat(out), stderr: Buffer.concat(err), code, signal,
          termination: reason ?? (signal === null ? 'exit' : 'signal'),
        } satisfies CommandResult;
      })().then(resolve, reject);
    });
    stdout.on('data', chunk => collect(out, chunk));
    stderr.on('data', chunk => collect(err, chunk));
    stdout.on('error', fail);
    stderr.on('error', fail);
    statusPipe?.setEncoding('utf8').on('data', chunk => { status += chunk; }).on('error', fail);
    const ignoreClosed = (error: Error) => {
      if (!hasCode(error, 'EPIPE') && !hasCode(error, 'ECONNRESET')) fail(error);
    };
    input.on('error', ignoreClosed);
    if (ownedGroup) owner.on('error', ignoreClosed);
    tick();
    if (!reason) {
      if (ownedGroup) owner.write(JSON.stringify({ args, env, fds: extraFds.length }) + '\n');
      input.end(stdin);
      if (progress) void sampleProgress();
    }
  });
}

export async function validateCommandFixture(): Promise<void> {
  const args = ['/fixture', 'literal argument'];
  const options = { cwd: '/', env: { PATH: '/fixture' }, timeoutMs: 1, maxOutputBytes: 0 };
  const clean = snapshot(args, options);
  assert.deepEqual(clean.args, args);
  assert.equal(Object.getPrototypeOf(clean.env), null);
  assert.ok(Object.hasOwn(clean.env, 'NODE_V8_COVERAGE'));
  assert.deepEqual(Object.keys(clean.env), ['PATH']);
  assert.throws(() => snapshot(args, { ...options, timeoutMs: 0 }), TypeError);
  assert.throws(() => snapshot(args, { ...options, extraFds: Array(17).fill(0) }), TypeError);
  assert.throws(() => requireDarwin('linux'), /only on macOS/);
  requireDarwin('darwin');

  let getterCalls = 0;
  const env = { get PATH() { getterCalls++; return '/fixture'; } };
  assert.throws(() => snapshot(args, { ...options, env }), /accessors/);
  assert.equal(getterCalls, 0);

  let iteratorCalls = 0;
  function* iterator() { iteratorCalls++; yield 66; }
  const original = Buffer.from('A');
  Object.defineProperty(original, 'valueOf', { value: () => Buffer.from('B') });
  Object.defineProperty(original, Symbol.iterator, { value: iterator });
  const copied = snapshot(args, { ...options, stdin: original }).stdin!;
  original[0] = 67;
  assert.equal(copied.toString(), 'A');
  copied[0] = 68;
  assert.equal(original.toString(), 'C');
  const forged = new DataView(new ArrayBuffer(1));
  Object.setPrototypeOf(forged, Buffer.prototype);
  Object.defineProperty(forged, Symbol.iterator, { value: iterator });
  assert.ok(Buffer.isBuffer(forged));
  assert.throws(() => snapshot(args, { ...options, stdin: forged }), /stdin Buffer/);
  assert.equal(iteratorCalls, 0);
  const proxy = new Proxy(original, {
    get(target, key, receiver) {
      if (key === Symbol.iterator) return iterator;
      return Reflect.get(target, key, receiver);
    },
  });
  assert.deepEqual([...proxy], [66]);
  assert.equal(iteratorCalls, 1);
  iteratorCalls = 0;
  assert.throws(() => snapshot(args, { ...options, stdin: proxy }), /proxies/);
  assert.equal(iteratorCalls, 0);
  assert.throws(() => snapshot(new Proxy(args, {}), options), /proxies/);
  assert.throws(() => snapshot(args, new Proxy(options, {})), /proxies/);
  assert.throws(() => snapshot(args, { ...options, env: new Proxy(options.env, {}) }), /proxies/);
  assert.throws(() => snapshot(args, { ...options, extraFds: new Proxy([], {}) }), /proxies/);

  const absent = Object.assign(new Error('group absent'), { code: 'ESRCH' });
  let clock = 0;
  let probes = 0;
  const now = () => clock;
  const wait = async (ms: number) => { clock += ms; };
  await confirmGroupGone(() => { if (++probes === 2) throw absent; }, now, wait);
  assert.equal(probes, 2);
  await assert.rejects(confirmGroupGone(() => {}, now, wait), /within grace/);
  const denied = Object.assign(new Error('probe denied'), { code: 'EPERM' });
  clock = 0;
  probes = 0;
  await confirmGroupGone(() => { throw ++probes === 1 ? denied : absent; }, now, wait);
  assert.equal(probes, 2);
  await assert.rejects(confirmGroupGone(() => { throw denied; }, now, wait), /within grace period \(kill EPERM\)/);
  clock = 0;
  probes = 0;
  await assert.rejects(confirmGroupGone(() => {
    if (++probes === 2) throw absent;
  }, now, async () => { clock = 101; }, 100), /within grace/);
  assert.equal(probes, 1);
}
