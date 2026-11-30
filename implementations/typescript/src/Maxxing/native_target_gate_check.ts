import assert from 'node:assert/strict';
import { constants as bufferConstants } from 'node:buffer';
import { posix } from 'node:path';
import { runCommand, type CommandResult } from './native_command.ts';
import {
  buildTargetGateInvocation, buildTargetGatePolicy, planTargetDependencyLinks, runTargetGate,
  targetDependencyPolicy, type TargetGateOptions,
} from './native_target_gate.ts';

export async function validateTargetGateFixture(): Promise<void> {
  const commands = [
    ['./check', 'two words', '', '$HOME; *', 'a"b\\c'],
    ['git', 'status', '--', '-literal'],
    ['/usr/bin/true', 'first health'],
    ['./health', 'last health'],
  ] as const;
  const options: TargetGateOptions = {
    settings: {
      branch: 'main',
      editable: ['src/**'],
      protected: ['.github/**'],
      checks: commands.slice(0, 2),
      health: commands.slice(2),
      get landing(): never { return assert.fail('Unexpected landing access'); },
    },
    snapshotDir: '/snapshot\\root"dir',
    tempDir: '/private/temp"gate\\dir',
    storeDir: '/store\\data"dir',
    stateDir: '/state"dir\\data',
    timeoutMs: Number.MAX_SAFE_INTEGER,
    maxOutputBytes: Math.min(bufferConstants.MAX_LENGTH, Number.MAX_SAFE_INTEGER),
  };
  const policy = [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-write*)',
    String.raw`(allow file-write* (subpath "/snapshot\\root\"dir") (subpath "/private/temp\"gate\\dir"))`,
    String.raw`(deny file-read* (subpath "/store\\data\"dir") (subpath "/state\"dir\\data"))`,
  ].join('\n');
  assert.equal(buildTargetGatePolicy(options.snapshotDir, options.tempDir, options.storeDir, options.stateDir), policy);

  const executables = ['/snapshot\\root"dir/check', 'git', '/usr/bin/true', '/snapshot\\root"dir/health'];
  const expectedArgv = (index: number) => [
    '/usr/bin/sandbox-exec', '-p', policy, executables[index], ...commands[index].slice(1),
  ];
  const expectedOptions = (timeoutMs: number, maxOutputBytes: number) => ({
    cwd: '/snapshot\\root"dir',
    env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', PWD: '/snapshot\\root"dir', TMPDIR: '/private/temp"gate\\dir' },
    timeoutMs,
    maxOutputBytes,
  });
  for (const index of [0, 1]) {
    const invocation = buildTargetGateInvocation(commands[index], options);
    assert.deepEqual(invocation.argv, expectedArgv(index));
    assert.deepEqual(invocation.commandOptions, expectedOptions(options.timeoutMs, options.maxOutputBytes));
    assert.equal(invocation.runner, runCommand);
  }

  type Outcome = Pick<CommandResult, 'termination' | 'code' | 'signal'>;
  const exited: Outcome = { termination: 'exit', code: 0, signal: null };
  const failures: readonly (Outcome | Error)[] = [
    { termination: 'exit', code: 7, signal: null },
    { termination: 'exit', code: null, signal: null },
    { termination: 'signal', code: null, signal: 'SIGTERM' },
    { termination: 'timeout', code: null, signal: 'SIGKILL' },
    { termination: 'output_limit', code: 0, signal: null },
    new Error('fixture runner rejection'),
  ];

  async function exercise(timeoutMs: number, maxOutputBytes: number, stopAt: number, failure?: Outcome | Error): Promise<void> {
    const results: CommandResult[] = commands.map((_, index) => ({
      ...(index === stopAt && failure && !(failure instanceof Error) ? failure : exited),
      stdout: Buffer.from([0, index, 255]),
      stderr: Buffer.from([255, index, 0]),
    }));
    let started = 0;
    let completed = 0;
    const runner: typeof runCommand = async (argv, commandOptions) => {
      const index = started++;
      assert.equal(index, completed, 'Runner calls must not overlap');
      assert.deepEqual(argv, expectedArgv(index));
      assert.deepEqual(commandOptions, expectedOptions(timeoutMs, maxOutputBytes));
      await Promise.resolve();
      await Promise.resolve();
      completed++;
      if (index === stopAt && failure instanceof Error) throw failure;
      return results[index];
    };
    const injected = { ...options, timeoutMs, maxOutputBytes, runner };
    assert.equal(buildTargetGateInvocation(commands[0], injected).runner, runner);

    const pending = runTargetGate(injected);
    if (failure instanceof Error) {
      await assert.rejects(pending, error => error === failure);
    } else {
      const receipts = await pending;
      assert.deepEqual(receipts, results.slice(0, stopAt + 1).map(({ termination, code, stdout, stderr }, index) => ({
        command: commands[index], termination, code, stdout, stderr,
      })));
      for (const [index, receipt] of receipts.entries()) {
        assert.equal(receipt.stdout, results[index].stdout);
        assert.equal(receipt.stderr, results[index].stderr);
      }
    }
    assert.equal(started, stopAt + 1);
    assert.equal(completed, started);
  }

  await exercise(1, 0, commands.length - 1);
  await exercise(options.timeoutMs, options.maxOutputBytes, commands.length - 1);
  for (const failure of failures) {
    for (const stopAt of [0, 2]) {
      await exercise(options.timeoutMs, options.maxOutputBytes, stopAt, failure);
    }
  }

  const root = options.snapshotDir;
  const dependencies = [
    { path: 'vendor/nested/z', from: '/preinstalled\\sdk"one/' },
    { path: 'vendor/a', from: `${root}-sibling/sdk` },
  ];
  const nested = `${root}/vendor/nested`;
  const destinations = [`${nested}/z`, `${root}/vendor/a`];
  const sourceEntries = new Map([
    [dependencies[0].from, ['@scope', '.vite-temp', '.vite-temp-next', 'index.js', '.cache', '.cache-old', 'cache']],
    [dependencies[1].from, ['.cache-only']],
  ]);
  const sourceFs = {
    readdir: (from: string) => {
      const names = sourceEntries.get(from);
      assert.ok(names, `Unexpected source read: ${from}`);
      return names;
    },
  };
  const entryLinks = ['@scope', 'index.js', 'cache'].map(name => ({
    path: `${destinations[0]}/${name}`, from: `${dependencies[0].from}${name}`,
  }));
  assert.deepEqual(planTargetDependencyLinks(root, [], sourceFs), []);
  assert.equal(targetDependencyPolicy([]), '');
  const plans = planTargetDependencyLinks(root, dependencies, sourceFs);
  assert.deepEqual(plans.map(({ path, from }) => ({ path, from })),
    destinations.map((path, index) => ({ path, from: dependencies[index].from })));
  assert.deepEqual(plans.map(plan => plan.links()), [entryLinks, []]);
  for (const from of [root, `${root}/`, `${root}//sdk/lib`]) {
    assert.throws(() => planTargetDependencyLinks(root, [{ ...dependencies[0], from }]), /source is inside snapshot/);
  }
  for (const path of ['.', '../lib', '/elsewhere/lib']) {
    assert.throws(() => planTargetDependencyLinks(root, [{ ...dependencies[0], path }]), /link is not below snapshot/);
  }
  const addition = [
    String.raw`(allow file-read* (subpath "/preinstalled\\sdk\"one/"))`,
    String.raw`(allow file-read* (subpath "/snapshot\\root\"dir-sibling/sdk"))`,
  ].join('\n');
  assert.equal(targetDependencyPolicy(dependencies), addition);

  type Entry = { kind: 'directory' | 'file' } | { kind: 'link'; from: string };
  const directory: Entry = { kind: 'directory' };
  const dangling: Entry = { kind: 'link', from: '/missing/sdk' };
  const { branch, editable, protected: protectedPaths, checks, health } = options.settings;
  const settingsWithDependencies = { branch, editable, protected: protectedPaths, checks, health,
    get landing() { return options.settings.landing; }, dependencies };
  const firstOperations = [
    ['mkdir', nested],
    ['readdir', dependencies[0].from],
    ['mkdir', destinations[0]],
    ...entryLinks.map(({ path, from }) => ['symlink', path, from]),
  ];
  const expectedOperations = [
    ...firstOperations,
    ['readdir', dependencies[1].from],
    ['mkdir', destinations[1]],
  ];
  for (const [occupied, occupant, error, expected] of [
    [undefined, undefined, undefined, expectedOperations],
    [destinations[0], { kind: 'file' }, /link path is occupied/, []],
    [destinations[0], directory, /link path is occupied/, []],
    [destinations[0], dangling, /link path is occupied/, []],
    [destinations[1], dangling, /link path is occupied/, firstOperations],
    [nested, dangling, /parent is not a directory/, []],
  ] as const) {
    const entries = new Map<string, Entry>([[root, directory], [`${root}/vendor`, directory]]);
    if (occupied && occupant) entries.set(occupied, occupant);
    if (occupied === destinations[0]) entries.set(nested, directory);
    const operations: string[][] = [];
    function insert(path: string, entry: Entry): void {
      assert.equal(entries.get(posix.dirname(path)), directory);
      assert.equal(entries.has(path), false, `Attempted to replace ${path}`);
      entries.set(path, entry);
    }
    let started = 0;
    const pending = runTargetGate({
      ...options,
      settings: settingsWithDependencies,
      filesystem: {
        lstat: path => {
          const entry = entries.get(path);
          return entry && { isDirectory: () => entry.kind === 'directory' };
        },
        mkdir: path => {
          insert(path, directory);
          operations.push(['mkdir', path]);
        },
        readdir: from => {
          operations.push(['readdir', from]);
          return sourceFs.readdir(from);
        },
        symlink: (from, path) => {
          insert(path, { kind: 'link', from });
          operations.push(['symlink', path, from]);
        },
      },
      runner: async argv => {
        assert.equal(error, undefined, 'Command invoked despite an occupied path');
        assert.deepEqual(operations, expected);
        const expectedInvocation = expectedArgv(started++);
        expectedInvocation[2] = `${policy}\n${addition}`;
        assert.deepEqual(argv, expectedInvocation);
        return { ...exited, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    });
    if (error) {
      await assert.rejects(pending, error);
      assert.equal(started, 0);
      assert.equal(entries.get(occupied!), occupant);
    } else {
      const receipts = await pending;
      assert.deepEqual(receipts.map(({ command, termination, code }) => [command, termination, code]),
        commands.map(command => [command, 'exit', 0]));
      assert.equal(started, commands.length);
    }
    assert.deepEqual(operations, expected);
  }
}
