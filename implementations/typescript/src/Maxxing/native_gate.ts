import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { runCommand, type CommandResult } from './native_command.ts';
import type { Goal } from './native_contracts.ts';

const sourceRoot = 'implementations/typescript/src/Maxxing/';
const git = '/Library/Developer/CommandLineTools/usr/bin/git';
const disk = '/usr/bin/hdiutil';
const sandbox = '/usr/bin/sandbox-exec';
const sourceLimit = 256 * 1024;
const outputLimit = 64 * 1024;
const selfcheckOutput = Buffer.from('PASS TypeScriptGitFixture\nselfcheck passed\n');
const verifier = `
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { SourceTextModule } from 'node:vm';
const bytes = readFileSync(0);
if (bytes.length > ${sourceLimit}) throw new Error('Source exceeds byte limit');
const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
new SourceTextModule(stripTypeScriptTypes(source, { mode: 'strip' }));
`;

type GateOptions = Readonly<{
  snapshot: string;
  sources: ReadonlyMap<string, Buffer>;
  checks: Goal['checks'];
  trustedEntry: Buffer;
  trustedDigest: string;
  store: string;
  state: string;
}>;

export type GateResult = CommandResult & { kind: Step['kind']; args: readonly string[]; passed: boolean };
type Step = { kind: 'syntax' | 'selfcheck' | 'check'; args: string[]; input?: Buffer; expected?: Buffer };

function boundedText(value: string, limit: number): Buffer {
  const bytes = Buffer.from(value);
  if (bytes.length > limit || value.includes('\0') || bytes.toString('utf8') !== value) {
    throw new Error('Invalid or oversized gate text');
  }
  return bytes;
}

function sourceSteps(sources: GateOptions['sources']): Step[] {
  if (sources.size > 64) throw new Error('Too many gate sources');
  const folded = new Set<string>();
  return [...sources.keys()].sort().map(path => {
    const name = path.slice(sourceRoot.length);
    if (!path.startsWith(sourceRoot) || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.ts$/.test(name) || path.length > 256 || folded.has(name.toLowerCase())) {
      throw new Error(`Invalid gate source path: ${JSON.stringify(path)}`);
    }
    folded.add(name.toLowerCase());
    const bytes = sources.get(path)!;
    if (bytes.length > sourceLimit) throw new Error(`Gate source exceeds byte limit: ${path}`);
    return { kind: 'syntax', args: [path], input: Buffer.from(bytes) };
  });
}

function checkSteps(checks: Goal['checks']): Step[] {
  if (checks.length > 32) throw new Error('Too many gate checks');
  return checks.map(({ args, expectedOutput }) => {
    if (args.length > 32) throw new Error('Too many gate arguments');
    for (const arg of args) boundedText(arg, 1024);
    return { kind: 'check', args: [...args], expected: boundedText(expectedOutput, 16 * 1024) };
  });
}

function matches(step: Step, result: CommandResult): boolean {
  if (result.termination !== 'exit' || result.code !== 0 || result.signal !== null) return false;
  if (step.kind === 'syntax') return true;
  if (result.stderr.length !== 0) return false;
  const expected = step.kind === 'selfcheck' ? selfcheckOutput : step.expected!;
  if (result.stdout.equals(expected)) return true;
  if (step.kind !== 'check' || expected.at(-1) === 10 || expected.at(-1) === 13) return false;
  return ['\n', '\r\n'].some(eol => result.stdout.equals(Buffer.concat([expected, Buffer.from(eol)])));
}

async function runSteps(syntax: Step[], checks: Step[], execute: (step: Step) => Promise<CommandResult>): Promise<GateResult[]> {
  const results: GateResult[] = [];
  async function run(step: Step): Promise<boolean> {
    const result = await execute(step);
    const passed = matches(step, result);
    results.push({ ...result, kind: step.kind, args: step.args, passed });
    return passed;
  }
  for (const step of syntax) await run(step);
  if (results.every(result => result.passed) && await run({ kind: 'selfcheck', args: ['selfcheck'] })) {
    for (const step of checks) await run(step);
  }
  return results;
}

function trustedPathComponent(path: string, executable: boolean, info: Pick<Stats, 'isFile' | 'isDirectory' | 'uid' | 'gid' | 'mode'>, uid: number | undefined, euid: number | undefined, groups: readonly number[]): boolean {
  const validType = executable ? info.isFile() && Boolean(info.mode & 0o100) : info.isDirectory();
  if (!validType || (info.mode & 0o6002) !== 0) return false;
  if ((info.mode & 0o020) !== 0) {
    return !executable && path === '/opt/homebrew/Cellar' && (info.mode & 0o7777) === 0o775
      && info.uid === euid && info.gid === 80 && groups.includes(80);
  }
  return info.uid === 0 || info.uid === uid;
}

function pinExecutable(path: string): string {
  const physical = realpathSync(path);
  if (physical !== path) throw new Error(`Executable is not a physical path: ${path}`);
  const uid = process.getuid?.();
  const euid = process.geteuid?.();
  const groups = process.getgroups?.() ?? [];
  for (let current = physical; ; current = dirname(current)) {
    if (!trustedPathComponent(current, current === physical, lstatSync(current), uid, euid, groups)) {
      throw new Error(`Untrusted executable path component: ${current}`);
    }
    if (current === '/') return physical;
  }
}

function sbplPath(path: string): string {
  if (!isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path)) throw new Error('Invalid sandbox path');
  return JSON.stringify(path);
}

function profile(node: string, scratch: string, entry: string | undefined, candidate: string | undefined, protectedPaths: string[], fork: boolean): string {
  const literal = (path: string) => `(literal ${sbplPath(path)})`;
  const subtree = (path: string) => `(subpath ${sbplPath(path)})`;
  const executables = fork ? [node, git] : [node];
  const read = [...['/', '/dev/null', '/dev/urandom', ...(fork ? [git] : []), ...(entry ? [entry] : [])].map(literal),
    ...['/usr/lib', '/System/Library', scratch, ...(candidate ? [candidate] : [])].map(subtree)];
  return [
    '(version 1)', '(deny default)', '(deny network*)', '(allow sysctl-read)',
    `(allow process-exec ${executables.map(literal).join(' ')})`,
    fork ? '(allow process-fork)' : '(deny process-fork)',
    '(allow file-read-metadata)',
    `(allow file-read* ${read.join(' ')})`,
    '(allow file-read-data (regex #"^/opt/homebrew/(Cellar/[^/]+/[^/]+|opt/[^/]+)/lib/[^/]+[.]dylib$" #"^/opt/homebrew/lib/[^/]+[.]dylib$"))',
    `(allow file-write* ${subtree(scratch)} ${literal('/dev/null')})`,
    ...protectedPaths.map(path => `(deny file-read* file-write* ${subtree(path)})`),
  ].join('\n');
}

function commandArgs(node: string, policy: string, step: Step, entry?: string): string[] {
  const prefix = [sandbox, '-p', policy, node, '--no-warnings', '--no-addons', '--experimental-strip-types'];
  return step.kind === 'syntax'
    ? [...prefix, '--experimental-vm-modules', '--input-type=module', '--eval', verifier]
    : [...prefix, '--', entry!, ...step.args];
}

function environment(home: string, tmp: string, config: string): Record<string, string> {
  return { HOME: home, TMPDIR: tmp, XDG_CONFIG_HOME: config, OPENSSL_CONF: '/dev/null', PATH: '/usr/bin:/bin', LC_ALL: 'C' };
}

async function diskCommand(args: string[]): Promise<void> {
  const result = await runCommand([disk, ...args], {
    cwd: '/', env: environment('/var/empty', '/private/tmp', '/var/empty'), timeoutMs: 30000, maxOutputBytes: outputLimit,
  });
  if (result.termination !== 'exit' || result.code !== 0) {
    throw new Error(`hdiutil ${args[0]} failed (${result.termination}, ${result.code}): ${result.stderr.toString('utf8')}`);
  }
}

async function cleanup<T>(work: () => Promise<T>, finish: () => void | Promise<void>): Promise<T> {
  let value: T;
  try {
    value = await work();
  } catch (error) {
    try { await finish(); } catch (failure) {
      throw new AggregateError([error, failure], 'Gate operation and cleanup failed');
    }
    throw error;
  }
  await finish();
  return value;
}

function createImageArgs(image: string): string[] {
  return ['create', '-size', '64m', '-fs', 'HFS+', '-volname', 'MaxxingGate', image];
}

async function scratchCommand(run: (mount: string, env: Record<string, string>) => Promise<CommandResult>): Promise<CommandResult> {
  const directory = mkdtempSync('/private/tmp/maxxing-native-gate-');
  const image = join(directory, 'scratch.dmg');
  const mount = join(directory, 'mount');
  let mounted = false;
  async function detach(): Promise<void> {
    if (!mounted && realpathSync(mount) === mount && lstatSync(mount).dev === lstatSync(directory).dev) return;
    try {
      await diskCommand(['detach', mount]);
    } catch (error) {
      try { await diskCommand(['detach', '-force', mount]); } catch (failure) {
        throw new AggregateError([error, failure], `Could not detach gate scratch at ${mount}`);
      }
    }
  }
  return cleanup(async () => {
    mkdirSync(mount, { mode: 0o700 });
    return cleanup(async () => {
      await diskCommand(createImageArgs(image));
      return cleanup(async () => {
        await diskCommand(['attach', '-nobrowse', '-noautoopen', '-mountpoint', mount, image]);
        mounted = true;
        if (lstatSync(mount).dev === lstatSync(directory).dev) throw new Error('Gate scratch is not a mounted volume');
        const home = join(mount, 'home');
        const tmp = join(mount, 'tmp');
        const config = join(mount, 'config');
        for (const path of [home, tmp, config]) mkdirSync(path, { mode: 0o700 });
        return run(mount, environment(home, tmp, config));
      }, detach);
    }, () => {
      if (lstatSync(mount).dev !== lstatSync(directory).dev) throw new Error(`Preserving attached gate image at ${image}`);
      try { unlinkSync(image); } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      } finally { rmdirSync(mount); }
    });
  }, () => rmdirSync(directory));
}

function protectedPath(path: string): string[] {
  const absolute = resolve(path);
  let ancestor = absolute;
  for (;;) {
    try {
      const canonical = join(realpathSync(ancestor), relative(ancestor, absolute));
      return canonical === absolute ? [absolute] : [absolute, canonical];
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT') || ancestor === '/') throw error;
      ancestor = dirname(ancestor);
    }
  }
}

export async function runGate({ snapshot, sources, checks, trustedEntry, trustedDigest, store, state }: GateOptions): Promise<GateResult[]> {
  if (process.platform !== 'darwin') throw new Error('Native gate is supported only on macOS');
  const node = realpathSync(process.execPath);
  if (!/^\/opt\/homebrew\/Cellar\/node\/[^/]+\/bin\/node$/.test(node)) throw new Error('Current Node is not a pinned Homebrew Cellar executable');
  pinExecutable(node);
  pinExecutable(git);
  const syntax = sourceSteps(sources);
  const explicit = checkSteps(checks);
  if (trustedEntry.length > sourceLimit) throw new Error('Trusted gate entry exceeds byte limit');
  const trusted = Buffer.from(trustedEntry);
  if (createHash('sha256').update(trusted).digest('hex') !== trustedDigest) throw new Error('Trusted gate entry digest mismatch');
  const candidate = realpathSync(snapshot);
  if (!lstatSync(candidate).isDirectory() || candidate === '/') throw new Error('Invalid gate snapshot directory');
  const entry = join(candidate, sourceRoot, 'main.ts');
  if (explicit.length && (realpathSync(entry) !== entry || !lstatSync(entry).isFile())) throw new Error('Invalid gate snapshot entry');
  const protectedPaths = [...new Set([...protectedPath(store), ...protectedPath(state)])];
  const trustedDirectory = mkdtempSync('/private/tmp/maxxing-native-trusted-');
  const trustedPath = join(trustedDirectory, 'main.mts');
  return cleanup(async () => {
    writeFileSync(trustedPath, trusted, { flag: 'wx', mode: 0o400 });
    return runSteps(syntax, explicit, step => scratchCommand((mount, env) => {
      const fork = step.kind === 'selfcheck';
      const stagedEntry = fork ? trustedPath : step.kind === 'check' ? entry : undefined;
      const policy = profile(node, mount, stagedEntry, step.kind === 'check' ? candidate : undefined, protectedPaths, fork);
      return runCommand(commandArgs(node, policy, step, stagedEntry), {
        cwd: mount, env, stdin: step.input, timeoutMs: fork ? 25000 : 5000, maxOutputBytes: outputLimit,
      });
    }));
  }, () => {
    try { unlinkSync(trustedPath); } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    } finally { rmdirSync(trustedDirectory); }
  });
}

export async function validateGateFixture(): Promise<void> {
  const cellar = '/opt/homebrew/Cellar';
  const cellarInfo = { isDirectory: () => true, isFile: () => false, uid: 501, gid: 80, mode: 0o40775 };
  assert.ok(trustedPathComponent(cellar, false, cellarInfo, 502, 501, [20, 80]));
  for (const info of [
    { ...cellarInfo, isDirectory: () => false, mode: 0o120775 },
    { ...cellarInfo, uid: 0 },
    { ...cellarInfo, uid: 502 },
    { ...cellarInfo, gid: 20 },
    ...[0o770, 0o1775, 0o777, 0o2775, 0o4775].map(mode => ({ ...cellarInfo, mode: 0o40000 | mode })),
  ]) {
    assert.ok(!trustedPathComponent(cellar, false, info, 502, 501, [80]));
  }
  assert.ok(!trustedPathComponent(cellar, false, cellarInfo, 501, undefined, [80]));
  assert.ok(!trustedPathComponent(cellar, false, cellarInfo, 501, 501, [20]));
  assert.ok(!trustedPathComponent(`${cellar}/node`, false, cellarInfo, 501, 501, [80]));
  const executable = { ...cellarInfo, isDirectory: () => false, isFile: () => true };
  for (const mode of [0o775, 0o757]) {
    assert.ok(!trustedPathComponent(cellar, true, { ...executable, mode }, 501, 501, [80]));
  }
  assert.deepEqual([disk, ...createImageArgs('/private/tmp/fixture/scratch.dmg')], [
    '/usr/bin/hdiutil', 'create', '-size', '64m', '-fs', 'HFS+', '-volname', 'MaxxingGate', '/private/tmp/fixture/scratch.dmg',
  ]);
  const node = '/opt/homebrew/Cellar/node/fixture/bin/node';
  const mount = '/private/tmp/a"b/mount';
  const trusted = '/private/tmp/trusted/main.mts';
  const isolated = profile(node, mount, undefined, undefined, ['/store', '/state'], false);
  assert.ok(isolated.includes('(deny process-fork)'));
  assert.ok(isolated.includes(`(allow process-exec (literal "${node}"))`));
  assert.ok(isolated.includes('(deny network*)'));
  assert.ok(isolated.includes('(deny file-read* file-write* (subpath "/store"))'));
  assert.ok(isolated.includes('(deny file-read* file-write* (subpath "/state"))'));
  assert.ok(isolated.includes(JSON.stringify(mount)));
  assert.ok(!isolated.includes(git));
  const fork = profile(node, mount, trusted, undefined, ['/store', '/state'], true);
  assert.ok(fork.includes('(allow process-fork)') && fork.includes(git));
  assert.ok(fork.includes(`(literal "${trusted}")`));
  assert.ok(!fork.split('\n').find(line => line.startsWith('(allow file-write*'))?.includes(trusted));
  const explicit = profile(node, mount, '/snapshot/main.ts', '/snapshot', ['/store', '/state'], false);
  for (const policy of [isolated, fork, explicit]) {
    assert.ok(!policy.includes('(subpath "/opt/homebrew'));
    assert.deepEqual(policy.split('\n').filter(line => line.startsWith('(allow file-read') && line.includes('/opt/homebrew')), [
      '(allow file-read-data (regex #"^/opt/homebrew/(Cellar/[^/]+/[^/]+|opt/[^/]+)/lib/[^/]+[.]dylib$" #"^/opt/homebrew/lib/[^/]+[.]dylib$"))',
    ]);
  }
  const syntax = sourceSteps(new Map(['z.ts', 'a.ts'].map(name => [sourceRoot + name, Buffer.from('throw new Error()')])));
  const checks = checkSteps([{ args: ['--version', '--eval'], expectedOutput: 'ok' }]);
  assert.deepEqual(commandArgs(node, isolated, syntax[0]).slice(-3), ['--input-type=module', '--eval', verifier]);
  assert.deepEqual(commandArgs(node, explicit, checks[0], '/snapshot/main.ts').slice(-4), ['--', '/snapshot/main.ts', '--version', '--eval']);
  const ok: CommandResult = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0, signal: null, termination: 'exit' };
  const calls: string[] = [];
  const results = await runSteps(syntax, checks, async step => {
    calls.push(step.args[0]);
    return { ...ok, stdout: step.kind === 'selfcheck' ? selfcheckOutput : Buffer.from(step.kind === 'check' ? 'ok\r\n' : '') };
  });
  assert.deepEqual(calls, [sourceRoot + 'a.ts', sourceRoot + 'z.ts', 'selfcheck', '--version']);
  assert.deepEqual(results.map(result => result.kind), ['syntax', 'syntax', 'selfcheck', 'check']);
  assert.ok(results.every(result => result.passed));
  assert.equal((await runSteps(syntax, checks, async () => ({ ...ok, code: 1 }))).length, 2);
  assert.equal((await runSteps(syntax, checks, async () => ok)).length, 3);
  assert.ok(!matches(checks[0], { ...ok, stdout: Buffer.from('ok\n\n') }));
  assert.ok(!matches({ ...checks[0], expected: Buffer.from('ok\n') }, { ...ok, stdout: Buffer.from('ok\r\n') }));
  assert.ok(!matches(checks[0], { ...ok, stdout: Buffer.from('ok'), stderr: Buffer.from('unexpected') }));
}
