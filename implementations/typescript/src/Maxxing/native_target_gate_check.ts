import assert from 'node:assert/strict';
import { constants as bufferConstants } from 'node:buffer';
import { posix } from 'node:path';
import { runCommand, type CommandResult } from './native_command.ts';
import {
  buildTargetGateInvocation, buildTargetGatePolicy, runTargetGate, type TargetGateOptions,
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
    '(deny default)',
    '(deny network*)',
    '(allow sysctl-read process-exec process-fork file-read-metadata)',
    String.raw`(allow file-read* (literal "/") (subpath "/snapshot\\root\"dir") (subpath "/private/temp\"gate\\dir") ` +
      '(subpath "/usr/bin") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/bin") ' +
      '(subpath "/System/Library") (subpath "/opt/homebrew/Cellar") (literal "/dev/null") (literal "/dev/urandom"))',
    '(deny file-write*)',
    String.raw`(allow file-write* (subpath "/snapshot\\root\"dir") (subpath "/private/temp\"gate\\dir") (literal "/dev/null"))`,
    String.raw`(deny file-read* (subpath "/store\\data\"dir") (subpath "/state\"dir\\data"))`,
  ].join('\n');
  assert.equal(buildTargetGatePolicy(options.snapshotDir, options.tempDir, options.storeDir, options.stateDir), policy);

  const executables = ['/snapshot\\root"dir/check', 'git', '/usr/bin/true', '/snapshot\\root"dir/health'];
  const expectedArgv = (index: number) => [
    '/usr/bin/sandbox-exec', '-p', policy, executables[index], ...commands[index].slice(1),
  ];
  const expectedOptions = (timeoutMs: number, maxOutputBytes: number) => ({
    cwd: '/snapshot\\root"dir',
    env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', PWD: '/snapshot\\root"dir', TMPDIR: '/private/temp"gate\\dir', OPENSSL_CONF: '/dev/null' },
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
  const { branch, editable, protected: protectedPaths, checks, health } = options.settings;
  const settingsWithDependencies = (dependencies: NonNullable<TargetGateOptions['settings']['dependencies']>) => ({
    branch, editable, protected: protectedPaths, checks, health,
    get landing() { return options.settings.landing; },
    dependencies,
  });
  const settings = settingsWithDependencies(dependencies);

  for (const [dependency, error] of [
    ...[root, `${root}/`, `${root}//sdk/lib`].map(from =>
      [{ ...dependencies[0], from }, /source is inside snapshot/] as const),
    ...['.', '../lib', '/elsewhere/lib'].map(path =>
      [{ ...dependencies[0], path }, /copy is not below snapshot/] as const),
  ]) {
    await assert.rejects(runTargetGate({
      ...options,
      settings: settingsWithDependencies([dependencies[0], dependency]),
      filesystem: {
        lstat: () => assert.fail('Inspected snapshot before validating dependencies'),
        mkdir: () => assert.fail('Created directory for invalid dependencies'),
      },
      runner: async () => assert.fail('Ran command for invalid dependencies'),
    }), error);
  }

  type Entry = 'directory' | 'file' | 'link';
  const occupiedError = /copy path is occupied/;
  const scenarios: {
    occupied?: readonly [string, Entry];
    error?: RegExp;
    failure?: Outcome | Error;
    copies: number;
    mkdir: boolean;
  }[] = [
    { copies: 2, mkdir: true },
    ...(['file', 'directory', 'link'] as const).map(kind => ({
      occupied: [destinations[0], kind] as const, error: occupiedError, copies: 0, mkdir: false,
    })),
    { occupied: [destinations[1], 'link'], error: occupiedError, copies: 1, mkdir: true },
    { occupied: [nested, 'link'], error: /parent is not a directory/, copies: 0, mkdir: false },
    ...failures.map((failure, index) => ({ failure, copies: index % 2 + 1, mkdir: true })),
  ];
  const copyArgv = dependencies.map(({ from }, index) => ['/bin/cp', '-c', '-R', from, destinations[index]]);
  const timeoutMs = 5000;
  const maxOutputBytes = 1024;
  const output = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  for (const { occupied, error, failure, copies, mkdir } of scenarios) {
    const entries = new Map<string, Entry>([[root, 'directory'], [`${root}/vendor`, 'directory']]);
    if (occupied) entries.set(...occupied);
    if (occupied?.[0] === destinations[0]) entries.set(nested, 'directory');
    const operations: (readonly string[])[] = [];
    function insertDirectory(path: string): void {
      assert.equal(entries.get(posix.dirname(path)), 'directory');
      assert.equal(entries.has(path), false, `Attempted to replace ${path}`);
      entries.set(path, 'directory');
    }
    let started = 0;
    let completed = 0;
    const pending = runTargetGate({
      ...options, settings, timeoutMs, maxOutputBytes,
      filesystem: {
        lstat: path => {
          const entry = entries.get(path);
          return entry && { isDirectory: () => entry === 'directory' };
        },
        mkdir: path => {
          insertDirectory(path);
          operations.push(['mkdir', path]);
        },
      },
      runner: async (argv, commandOptions) => {
        const index = started++;
        operations.push(argv);
        assert.equal(index, completed, 'Runner calls must not overlap');
        assert.deepEqual(commandOptions, expectedOptions(timeoutMs, maxOutputBytes));
        if (index < copies) {
          assert.deepEqual(argv, copyArgv[index]);
          assert.equal(entries.get(posix.dirname(destinations[index])), 'directory');
          assert.equal(entries.has(destinations[index]), false);
          await Promise.resolve();
          completed++;
          if (index === copies - 1 && failure) {
            if (failure instanceof Error) throw failure;
            return { ...failure, ...output };
          }
          insertDirectory(destinations[index]);
        } else {
          assert.ok(!error && !failure, 'Check invoked after dependency setup failed');
          assert.deepEqual(argv, expectedArgv(index - copies));
          assert.ok(destinations.every(path => entries.get(path) === 'directory'));
          completed++;
        }
        return { ...exited, ...output };
      },
    });
    if (error) {
      await assert.rejects(pending, error);
    } else if (failure) {
      const index = copies - 1;
      const message = `Target dependency copy failed: ${dependencies[index].from} -> ${destinations[index]}`;
      await assert.rejects(pending, failure instanceof Error
        ? { message, cause: failure }
        : { message: `${message} (${failure.termination}, code ${failure.code})` });
    } else {
      const receipts = await pending;
      assert.deepEqual(receipts.map(({ command, termination, code }) => [command, termination, code]),
        commands.map(command => [command, 'exit', 0]));
    }
    if (occupied) assert.equal(entries.get(occupied[0]), occupied[1]);
    assert.deepEqual(operations, [
      ...(mkdir ? [['mkdir', nested]] : []),
      ...copyArgv.slice(0, copies),
      ...(error || failure ? [] : commands.map((_, index) => expectedArgv(index))),
    ]);
    assert.equal(completed, started);
  }
}
