import assert from 'node:assert/strict';
import { constants as bufferConstants } from 'node:buffer';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { types } from 'node:util';

export type CommandOptions = {
  cwd: string;
  env: Record<string, string>;
  stdin?: Buffer;
  timeoutMs: number;
  maxOutputBytes: number;
  ownedGroup?: boolean;
  extraFds?: number[];
};

export type CommandResult = {
  stdout: Buffer;
  stderr: Buffer;
  code: number | null;
  signal: NodeJS.Signals | null;
  termination: 'exit' | 'signal' | 'timeout' | 'output_limit';
};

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
  return { args, cwd, env, stdin, timeoutMs, maxOutputBytes, ownedGroup: ownedGroup ?? true, extraFds };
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
): Promise<void> {
  const deadline = now() + 100;
  while (now() < deadline) {
    try {
      probe();
    } catch (error) {
      if (!hasCode(error, 'ESRCH')) throw error;
      if (now() < deadline) return;
      break;
    }
    const remaining = deadline - now();
    if (remaining > 0) await wait(Math.min(5, remaining));
  }
  throw new Error('Could not confirm owned process group cleanup within grace period');
}

export async function runCommand(argv: readonly string[], options: CommandOptions): Promise<CommandResult> {
  requireDarwin(process.platform);
  const { args, cwd, env, stdin, timeoutMs, maxOutputBytes, ownedGroup, extraFds } = snapshot(argv, options);
  const deadline = performance.now() + timeoutMs;
  const child = spawn(args[0], args.slice(1), {
    cwd, env, shell: false, detached: ownedGroup,
    stdio: ['pipe', 'pipe', 'pipe', ...extraFds],
  });
  const pid = child.pid;
  const stdout = child.stdout!;
  const stderr = child.stderr!;
  const input = child.stdin!;

  return new Promise<CommandResult>((resolve, reject) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let used = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reason: 'timeout' | 'output_limit' | undefined;
    let failure: Error | undefined;
    let killAttempted = false;
    let exited = false;

    function kill(): void {
      if (killAttempted || pid === undefined || (!ownedGroup && exited)) return;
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
      stdout.destroy();
      stderr.destroy();
    }

    function stop(why: 'timeout' | 'output_limit'): void {
      reason ??= why;
      kill();
      closePipes();
    }

    function tick(): void {
      const remaining = deadline - performance.now();
      if (remaining <= 0) stop('timeout');
      else timer = setTimeout(tick, Math.min(0x7fffffff, Math.ceil(remaining)));
    }

    function collect(target: Buffer[], chunk: Buffer): void {
      if (reason || failure) return;
      if (performance.now() >= deadline) {
        stop('timeout');
        return;
      }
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
      if (ownedGroup) kill();
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (!reason && performance.now() >= deadline) reason = 'timeout';
      exited = true;
      if (ownedGroup) kill();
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
    input.on('error', error => {
      if (!hasCode(error, 'EPIPE')) fail(error);
    });
    tick();
    if (!reason) input.end(stdin);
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
  clock = 0;
  probes = 0;
  await assert.rejects(confirmGroupGone(() => {
    if (++probes === 2) throw absent;
  }, now, async () => { clock = 101; }), /within grace/);
  assert.equal(probes, 1);
}
