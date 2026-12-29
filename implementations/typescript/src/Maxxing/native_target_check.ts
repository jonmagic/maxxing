import assert from 'node:assert/strict';
import { parseTargetSettings, pathAllowed, type TargetSettings } from './native_target.ts';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, basename, dirname } from 'node:path';
import { checkTargetStoragePaths, parseTargetQueue, withTargetSnapshot } from './native_target_manifest.ts';
import { constants as bufferConstants } from 'node:buffer';
import { runCommand, type CommandResult } from './native_command.ts';
import { buildTargetGateInvocation, buildTargetGatePolicy, runTargetGate, type TargetGateOptions } from './native_target_gate.ts';
import { createHash } from 'node:crypto';
import { executable, gitIO, pinTargetGit, type GitIO } from './native_git.ts';
import { stageTargetWith } from './native_target_git.ts';
import { activeContracts, type HistoryCommit } from './native_git_history.ts';

const baseSettings = {
  branch: 'release/v1.2',
  editable: ['README.md', 'src/pre*post.ts', 'assets/**/index.json', 'literal/[a]?.txt', 'open/**'],
  protected: ['src/preprivatepost.ts', 'open/**/secret', 'open/private/**'],
  checks: [['./bin/check', '  a b  ', '"quoted"', 'x\ty'], ['node', 'one; two']],
  health: [['health', ' trailing '], ['./health', '--strict']],
  landing: 'local',
} as const satisfies TargetSettings;

function encode(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value));
}

function rejects(raw: Buffer, label: string): void {
  assert.throws(() => parseTargetSettings(raw), { name: 'Error', message: 'invalid target settings' }, label);
}

function accepts(expected: TargetSettings): TargetSettings {
  const settings = parseTargetSettings(encode(expected));
  assert.deepEqual(settings, expected);
  for (const item of [settings, settings.editable, settings.protected, settings.checks,
    settings.health, ...settings.checks, ...settings.health]) assert.ok(Object.isFrozen(item));
  return settings;
}

export function validateTargetFixture(): void {
  const settings = accepts(baseSettings);
  assert.equal(Object.hasOwn(settings, 'dependencies'), false);
  const all = accepts({ ...baseSettings, branch: '@', editable: ['**'], protected: [],
    checks: [['check']], health: [['health']], landing: 'pr' });
  const sequence = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
  accepts({
    ...baseSettings,
    branch: 'topic./unicode-é]',
    editable: sequence(64, 'edit'),
    protected: sequence(64, 'protect'),
    checks: sequence(16, './check').map(exe => [exe, ...sequence(31, 'check arg ')]),
    health: sequence(16, 'health').map(exe => [exe, ...sequence(31, 'health arg ')]),
  });

  const json = JSON.stringify(baseSettings);
  const bytes = Buffer.from(json);
  const position = bytes.indexOf('release');
  const malformed = Buffer.concat([bytes.subarray(0, position), Buffer.from([0xc3, 0x28]), bytes.subarray(position)]);
  rejects(malformed, 'malformed UTF-8 inside a string');
  rejects(Buffer.from(json.slice(0, -1)), 'malformed JSON');
  rejects(Buffer.from(json + '\n{}'), 'trailing JSON document');
  rejects(Buffer.from(json + 'x'), 'trailing non-JSON text');
  for (const [member, value] of Object.entries(baseSettings)) {
    const missing: Record<string, unknown> = { ...baseSettings };
    delete missing[member];
    rejects(encode(missing), `missing ${member}`);
    rejects(Buffer.from(`${json.slice(0, -1)},${JSON.stringify(member)}:${JSON.stringify(value)}}`), `duplicate ${member}`);
  }
  rejects(Buffer.from(json.replace('"branch":', '"\\u0062ranch":').slice(0, -1) + ',"branch":"other"}'), 'escaped duplicate');
  rejects(encode({ ...baseSettings, extra: true }), 'unknown member');
  rejects(Buffer.from(json.replace('"branch":', '"__proto__":')), 'unknown member replacing a required member');

  for (const root of [null, [], 'settings', 1, true]) rejects(encode(root), 'non-object root');
  function rejectField(field: keyof TargetSettings, value: unknown, label: string): void {
    rejects(encode({ ...baseSettings, [field]: value }), `${field}: ${label}`);
  }
  rejectField('branch', 1, 'non-string branch');
  rejectField('landing', null, 'non-string landing');
  rejectField('landing', 'remote', 'unsupported landing');
  for (const branch of ['', 'HEAD', '-topic', '@{-1}', '.topic', 'a/.b', 'a.lock/b', 'a/b.lock',
    'a..b', 'a/b.', 'a//b', '/a', 'a/', ...[' ', '\t', '\n', '\0', '\x7f', '~', '^', ':',
      '?', '*', '[', '\\', '@{'].map(char => `a${char}b`)]) rejectField('branch', branch, JSON.stringify(branch));

  const invalidPaths = ['', '/src/a', 'src/a/', 'src//a', '.', '..', './a', '../a', 'src/./a',
    'src/../a', 'src\\a', 'src/\0a'];
  for (const field of ['editable', 'protected'] as const) {
    rejectField(field, 'src', 'non-array patterns');
    rejectField(field, [1], 'non-string pattern');
    rejectField(field, sequence(65, 'path'), 'too many patterns');
    for (const pattern of [...invalidPaths, 'a/**b', 'a/b**', 'a/b**c', 'a/***/b']) {
      rejectField(field, [pattern], JSON.stringify(pattern));
    }
  }
  rejectField('editable', [], 'too few patterns');

  const dependency = { path: 'vendor/lib', from: '/preinstalled/lib' };
  const maxDependencies = [
    { path: 'vendor/z/[a]?.lib', from: '/preinstalled//z pkg/' },
    { path: 'vendor/a', from: '/preinstalled/.cache/a..b' },
    ...sequence(6, 'vendor/lib').map(path => ({ path, from: `/preinstalled/${path}` })),
  ];
  accepts({ ...baseSettings, dependencies: [] });
  accepts({ ...baseSettings, dependencies: maxDependencies });
  for (const [label, value] of [
    ['non-array', dependency],
    ['nine entries', [...maxDependencies, dependency]],
    ...[null, [], 'entry', 1].map(entry => ['non-object entry', [entry]] as const),
    ['missing path', [{ from: dependency.from }]],
    ['missing from', [{ path: dependency.path }]],
    ['wrong fields', [{ path: dependency.path, other: dependency.from }]],
    ['extra field', [{ ...dependency, extra: true }]],
    ['non-string path', [{ ...dependency, path: 1 }]],
    ['non-string from', [{ ...dependency, from: null }]],
    ...[...invalidPaths, 'vendor/*lib', 'vendor/**/lib', 'README.md', 'src/prelongpost.ts',
      'src/preprivatepost.ts', 'assets/a/b/index.json', 'open/private/lib'].map(path =>
      [`invalid path ${JSON.stringify(path)}`, [{ ...dependency, path }]] as const),
    ...['', 'preinstalled/lib', '/./lib', '/preinstalled/./lib', '/preinstalled/lib/.',
      '/../lib', '/preinstalled/../lib', '/preinstalled/lib/..', '/preinstalled/\0lib'].map(from =>
      [`invalid from ${JSON.stringify(from)}`, [{ ...dependency, from }]] as const),
  ] as const) rejectField('dependencies', value, label);

  for (const field of ['checks', 'health'] as const) {
    rejectField(field, {}, 'non-array commands');
    rejectField(field, [], 'too few commands');
    rejectField(field, sequence(17, 'cmd').map(exe => [exe]), 'too many commands');
    rejectField(field, ['cmd'], 'non-array argv');
    rejectField(field, [[]], 'too few argv entries');
    rejectField(field, [sequence(33, 'arg')], 'too many argv entries');
    rejectField(field, [['cmd', false]], 'non-string argv entry');
    rejectField(field, [[' \t\n']], 'blank executable');
    rejectField(field, [['cmd', '']], 'empty argument');
    rejectField(field, [['cmd', '\u00a0\t']], 'blank argument');
    for (const exe of ['/bin/tool', 'bin/tool', '../tool', 'bin\\tool', 'C:\\tool',
      './', './bin/', '.', '..', './.', './..', 'to\0ol']) {
      rejectField(field, [[exe]], `disallowed executable ${JSON.stringify(exe)}`);
    }
  }

  const paths: readonly (readonly [string, boolean])[] = [
    ['README.md', true], ['README.md.bak', false], ['docs/README.md', false], ['readme.md', false],
    ['literal/[a]?.txt', true], ['literal/a1.txt', false],
    ['src/prepost.ts', true], ['src/prelongpost.ts', true], ['src/pre\npost.ts', true],
    ['src/pre*post.ts', true], ['src/pre/longpost.ts', false], ['src/Prepost.ts', false],
    ['src/preprivatepost.ts', false],
    ['assets/index.json', true], ['assets/a/index.json', true], ['assets/a/b/index.json', true],
    ['assets/myindex.json', false], ['assets/a/index.json/extra', false],
    ['open', true], ['open/normal/file', true], ['open/secret', false], ['open/a/b/secret', false],
    ['open/private', false], ['open/private/file', false], ['open/Secret', true],
    ['unmatched', false],
  ];
  for (const [path, allowed] of paths) assert.equal(pathAllowed(settings, path), allowed, JSON.stringify(path));
  for (const path of invalidPaths) assert.equal(pathAllowed(all, path), false, JSON.stringify(path));
  assert.equal(pathAllowed(all, 'otherwise/unmatched'), true);
}

const raw = (value: unknown) => Buffer.from(JSON.stringify(value));

export function validateTargetManifestFixture(): void {
  const settings = parseTargetSettings(raw({
    branch: 'main', editable: ['src/**'], protected: ['src/locked/**'],
    checks: [['check']], health: [['health']], landing: 'local',
  }));
  const goal = {
    id: '1Goal.a_b-c', ambitionId: 'Ambition', title: ' Build ', body: 'caf\u00e9',
    editableFiles: ['src/nested/mainFixture.py'], contextFiles: ['README.md', 'src/locked/input'],
    checks: [{ args: ['', ' --check '], expectedOutput: '' }],
  };
  const next = { ...goal, id: 'next', contextFiles: [] };
  const manifest = {
    openAiCallsPerDay: 0,
    openAiBuilder: { provider: 'openai', model: 'builder', effort: 'low' },
    copilotBuilder: { provider: 'copilot', model: 'builder', effort: 'low' },
    copilotReviewer: { provider: 'copilot', model: 'reviewer', effort: 'low' },
    goals: [goal, next],
  };
  const parse = (overrides: Record<string, unknown>) => parseTargetQueue(raw({ ...manifest, ...overrides }), settings);
  const withGoal = (overrides: Record<string, unknown>) => parse({ goals: [goal, { ...next, ...overrides }] });
  const queue = parse({});
  assert.deepEqual(queue, { ...manifest, retryFailedCandidate: false });
  const first = queue.goals[0];
  for (const value of [queue, queue.openAiBuilder, queue.copilotBuilder, queue.copilotReviewer,
    queue.goals, first, first.editableFiles, first.contextFiles, first.checks, first.checks[0], first.checks[0].args]) {
    assert.ok(Object.isFrozen(value));
  }
  assert.deepEqual(withGoal({ dependsOn: [goal.id] }).goals[1].dependsOn, [goal.id]);
  const mixed = goal.id === goal.id.toUpperCase() ? goal.id.toLowerCase() : goal.id.toUpperCase();
  assert.deepEqual(withGoal({ dependsOn: [mixed, goal.id] }).goals[1].dependsOn, [goal.id]);
  assert.throws(() => withGoal({ id: 'Next', dependsOn: ['nEXT'] }), /depends on itself/);
  assert.equal(parse({ retryFailedCandidate: true, openAiCallsPerDay: 10 }).retryFailedCandidate, true);
  const atLimit = 'a'.repeat(128);
  const longPath = 'src/' + 'a'.repeat(252);
  const boundary = { ...next, id: atLimit, ambitionId: atLimit, editableFiles: [longPath], checks: [{ args: [], expectedOutput: ' ok ' }] };
  assert.deepEqual(withGoal(boundary).goals[1], boundary);

  const rejects = (read: (fields: Record<string, unknown>) => unknown,
    cases: readonly (readonly [Record<string, unknown>, RegExp])[]) => {
    for (const [fields, error] of cases) assert.throws(() => read(fields), error);
  };
  rejects(parse, [
    [{ extra: true }, /unexpected field extra/],
    [{ goals: undefined }, /missing field goals/],
    [{ goals: [] }, /invalid goal count/],
    [{ goals: Array(129).fill(goal) }, /invalid goal count/],
    [{ goals: [goal, null] }, /expected an object/],
    [{ openAiCallsPerDay: -1 }, /integer from 0 to 10/],
    [{ openAiCallsPerDay: 11 }, /integer from 0 to 10/],
    [{ openAiCallsPerDay: 0.5 }, /integer from 0 to 10/],
    [{ openAiCallsPerDay: '0' }, /integer from 0 to 10/],
    [{ retryFailedCandidate: null }, /must be boolean/],
    [{ openAiBuilder: manifest.copilotBuilder }, /expected openai provider/],
    [{ copilotBuilder: manifest.openAiBuilder }, /expected copilot provider/],
    [{ copilotReviewer: { ...manifest.copilotReviewer, model: ' BUILDER ' } }, /models must be distinct/],
    [{ openAiBuilder: { ...manifest.openAiBuilder, model: ' ' } }, /expected model text/],
    [{ openAiBuilder: { ...manifest.openAiBuilder, model: 'a'.repeat(129) } }, /model.*byte limit/],
    [{ copilotBuilder: { ...manifest.copilotBuilder, effort: 'a'.repeat(65) } }, /effort.*byte limit/],
    [{ copilotReviewer: { ...manifest.copilotReviewer, extra: true } }, /unexpected field extra/],
  ]);
  rejects(withGoal, [
    [{ language: 'typescript' }, /unexpected field language/],
    [{ checks: undefined }, /missing field checks/],
    [{ id: goal.id.toLowerCase() }, /duplicate goal/],
    [{ dependsOn: ['next'] }, /depends on itself/],
    [{ dependsOn: ['missing'] }, /depends on unknown goal missing/],
    [{ id: atLimit + 'a' }, /id.*byte limit/],
    [{ ambitionId: atLimit + 'a' }, /ambitionId.*byte limit/],
    [{ title: ' ' }, /expected title text/],
    [{ title: '\u00e9'.repeat(257) }, /title.*byte limit/],
    [{ body: false }, /expected body text/],
    [{ body: 'a'.repeat(64 * 1024 + 1) }, /body.*byte limit/],
    [{ editableFiles: [] }, /invalid path count/],
    [{ editableFiles: Array(65).fill(longPath) }, /invalid path count/],
    [{ contextFiles: Array(65).fill(longPath) }, /invalid path count/],
    [{ editableFiles: ['README.md'] }, /protected path/],
    [{ editableFiles: ['src/locked/input'] }, /protected path/],
    [{ editableFiles: ['src/a', 'src/A'] }, /overlapping or case-aliased path/],
    [{ contextFiles: ['src/nested/MainFixture.py'] }, /overlapping or case-aliased path/],
    [{ editableFiles: ['src/nested/MainFixture.py'] }, /first spelling was/],
    [{ contextFiles: ['readme.md'] }, /first spelling was/],
    [{ checks: [] }, /invalid check count/],
    [{ checks: Array(33).fill(goal.checks[0]) }, /invalid check count/],
    [{ checks: [{ args: [] }] }, /missing field expectedOutput/],
    [{ checks: [{ ...goal.checks[0], extra: true }] }, /unexpected field extra/],
    [{ checks: [{ ...goal.checks[0], args: Array(33).fill('') }] }, /invalid argument count/],
    [{ checks: [{ ...goal.checks[0], args: [0] }] }, /expected argument text/],
    [{ checks: [{ ...goal.checks[0], args: ['a'.repeat(1025)] }] }, /argument.*byte limit/],
    [{ checks: [{ ...goal.checks[0], expectedOutput: 0 }] }, /expected expected output text/],
    [{ checks: [{ ...goal.checks[0], expectedOutput: 'a'.repeat(16 * 1024 + 1) }] }, /expected output.*byte limit/],
  ]);
  for (const field of ['id', 'ambitionId']) {
    for (const value of ['', 0, '-start', '_start', '.start', 'a/z', 'a z', 'a\n', 'a\u00e9', 'a'.repeat(257)]) {
      assert.throws(() => withGoal({ [field]: value }), { message: 'Invalid trailer identifier' });
    }
  }
  for (const field of ['editableFiles', 'contextFiles']) {
    for (const path of ['/src/a', 'src//a', 'src/a/', 'src/./a', 'src/../a', 'src\\a']) {
      assert.throws(() => withGoal({ [field]: [path] }), /out-of-scope path/);
    }
    assert.throws(() => withGoal({ [field]: [longPath + 'a'] }), /path.*byte limit/);
    assert.throws(() => withGoal({ [field]: ['src/\0a'] }), /invalid text/);
  }
  const source = JSON.stringify(manifest);
  const malformed: readonly (readonly [Buffer, RegExp])[] = [
    [Buffer.alloc(1024 * 1024 + 1), /queue exceeds its byte limit/],
    [Buffer.from([0xc0, 0xaf]), /queue is not UTF-8/],
    [Buffer.from('\uFEFF' + source), /queue contains invalid text/],
    [Buffer.from(source.replace('"id":"next"', '"id":"next","\\u0069d":"other"')), /duplicate JSON key/],
    [Buffer.from(source.replace('caf\u00e9', '\\ud800')), /invalid text/],
    [Buffer.from('['.repeat(34) + ']'.repeat(34)), /JSON nesting exceeds its limit/],
    [Buffer.from(source + ' true'), /trailing JSON data/],
  ];
  for (const [input, error] of malformed) assert.throws(() => parseTargetQueue(input, settings), error);
  validateStorage();
}

function validateStorage(): void {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'maxxing-target-manifest-'));
  try {
    const store = join(root, 'store');
    const state = join(root, 'store-state');
    const missing = join(root, 'missing');
    mkdirSync(store);
    assert.equal(checkTargetStoragePaths(store, state), state);
    mkdirSync(state);
    assert.equal(checkTargetStoragePaths(store, state), state);

    const alias = join(root, 'alias');
    const dangling = join(root, 'dangling');
    symlinkSync(state, alias, 'dir');
    symlinkSync(missing, dangling, 'dir');
    for (const [candidate, error] of [
      [store, { message: 'State and store overlap' }],
      [join(store, 'state'), { message: 'State and store overlap' }],
      [root, { message: 'State and store overlap' }],
      [join(alias, 'child'), { message: 'State path is not canonical' }],
      [alias, { message: 'State path is not canonical' }],
      [join(missing, 'child'), { code: 'ENOENT' }],
      [dangling, { code: 'ENOENT' }],
    ] as const) {
      assert.throws(() => checkTargetStoragePaths(store, candidate), error);
    }

    for (const protectedRoot of [store, state]) {
      const temporaryRoot = join(protectedRoot, 'tmp');
      mkdirSync(temporaryRoot);
      // A replay can validate storage without opening snapshot scratch space.
      assert.equal(checkTargetStoragePaths(store, state), state);
      const create = () => assert.fail('snapshot creation must not start');
      for (const temp of [protectedRoot, temporaryRoot]) {
        assert.throws(() => withTargetSnapshot(store, state, create, temp),
          { message: 'Temporary root overlaps protected storage' });
      }
    }
    assert.throws(() => withTargetSnapshot(store, state, () => assert.fail('snapshot creation must not start'), alias),
      { message: 'Temporary root overlaps protected storage' });
    assert.equal(withTargetSnapshot(store, state, physical => physical, root), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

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

export function targetGitFixturePlan(directory: string): Readonly<{ store: string; initArgs: readonly string[]; cleanupPath: string }> {
  const store = join(directory, 'target.git');
  return { store, initArgs: ['init', '--bare', '--object-format=sha1', store], cleanupPath: directory };
}

const ref = 'refs/heads/main';
const b = Buffer.from;
const empty = b('');
const content = b([255, 10]);
const path = 'notes.txt';
const hash = (kind: string, data: Buffer) => createHash('sha1').update(`${kind} ${data.length}\0`).update(data).digest('hex');
const base = hash('tree', empty);
const body = b(`tree ${base}\nauthor A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\nbase\n`);
const commit = hash('commit', body);
const blob = hash('blob', content);
const record = Buffer.concat([b(`100644 ${path}\0`), b(blob, 'hex')]);
const tree = hash('tree', record);
const diffArgs = ['diff-tree', '-r', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--no-commit-id', '--src-prefix=a/', '--dst-prefix=b/', '--diff-algorithm=myers'];
const patch = Buffer.concat([b(`diff --git a/${path} b/${path}\nnew file mode 100644\nindex ${'0'.repeat(40)}..${blob}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+`), content]);

function memory(store: string, fs: Map<string, Buffer | null>): GitIO {
  for (const p of ['', 'objects', 'refs', 'refs/heads']) fs.set(join(store, p), null);
  fs.set(join(store, 'HEAD'), b(`ref: ${ref}\n`));
  fs.set(join(store, ref), b(commit + '\n'));
  fs.set(join(store, 'config'), b('[core]\nrepositoryformatversion=0\nbare=true\n'));
  let fd = '';
  const stat: GitIO['stat'] = p => {
    const data = fs.get(p);
    assert.notEqual(data, undefined);
    return {
      dev: 1n, ino: 1n, uid: 1n, gid: 1n, nlink: 1n, mtimeNs: 0n, ctimeNs: 0n,
      mode: data ? 0o100600n : 0o40700n, size: BigInt(data?.length ?? 0),
      isFile: () => !!data, isDirectory: () => data === null,
    };
  };
  const objects = new Map([[commit, body], [base, empty], [blob, content], [tree, record]]);
  const replies: Record<string, Buffer> = {
    config: b('core.repositoryformatversion\n0\0core.bare\ntrue\0'),
    'read-tree': empty, 'update-index': empty, 'hash-object': b(blob + '\n'),
    'write-tree': b(tree + '\n'), 'diff-tree': patch,
  };
  return {
    owner: () => 1n, realpath: p => p, stat, fstat: () => stat(fd), exists: p => fs.has(p),
    openSync(p, flags) { fd = p; if (flags === 'wx') fs.set(p, empty); return 1; },
    closeSync() {},
    readSync: (_, out, at, n) => fs.get(fd)!.copy(out, at, at, at + n),
    writeFileSync(_, data) { fs.set(fd, data); },
    unlinkSync(p) { assert.ok(fs.delete(p)); },
    openDirectory(p) {
      const children = [...fs.keys()].filter(n => dirname(n) === p);
      return { readSync: () => children.length ? { name: basename(children.shift()!) } : null, closeSync() {} };
    },
    async runCommand(argv, options) {
      const config = argv[2] === 'config';
      if (!config) assert.equal(argv[2], `--git-dir=${store}`);
      const [cmd, , id] = argv.slice(config ? 2 : argv.lastIndexOf('-c') + 2);
      if (cmd === 'update-index') assert.deepEqual(options?.stdin, b(`100644 ${blob}\t${path}\0`));
      const stdout = cmd === 'cat-file' ? objects.get(id) : replies[cmd];
      assert.ok(stdout, argv.join(' '));
      return { stdout, stderr: empty, code: 0, signal: null, termination: 'exit' };
    },
  };
}

async function scenario(live: boolean): Promise<void> {
  const dir = live ? mkdtempSync(join(gitIO.realpath(tmpdir()), 'target-')) : '/memory';
  const { store, initArgs, cleanupPath } = targetGitFixturePlan(dir);
  const fs = new Map<string, Buffer | null>([[dir, null]]);
  const git = live ? gitIO : memory(store, fs);
  const fail = new Error('write-tree failure');
  const denied = /protected or out-of-scope edit path/;
  const settings = { editable: [path, 'private.txt'], protected: ['private.txt'] } as TargetSettings;
  function remove(p: string): void {
    if (!live) {
      for (const key of fs.keys()) if (key === p || key.startsWith(p + '/')) fs.delete(key);
    } else if (p === dir) rmSync(p, { recursive: true });
    else rmdirSync(p);
  }
  try {
    assert.equal(store, dir + '/target.git');
    assert.deepEqual(initArgs, ['init', '--bare', '--object-format=sha1', store]);
    assert.equal(cleanupPath, dir);
    if (live) {
      const hashArgs = ['-w', '--stdin'];
      for (const [args, stdin] of [
        [initArgs], [['symbolic-ref', 'HEAD', ref]], [['hash-object', '-t', 'tree', ...hashArgs], empty],
        [['hash-object', '-t', 'commit', ...hashArgs], body], [['update-ref', ref, commit]],
      ] as const) {
        const prefix = args === initArgs ? [] : [`--git-dir=${store}`];
        const r = await git.runCommand([executable, '--no-replace-objects', ...prefix, ...args], {
          cwd: dir, stdin, timeoutMs: 10000, maxOutputBytes: 65536,
          env: { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TEMPLATE_DIR: '', GIT_ALLOW_PROTOCOL: '' },
        });
        assert.ok(r.termination === 'exit' && r.code === 0, r.stderr.toString());
      }
    }
    const changedGroup = /changed file: .*\/refs\/heads\/main$/;
    for (const [extra, error] of [['', null], ['private.txt', denied], ['outside.txt', denied], ['', fail], ['', changedGroup]] as const) {
      const edits = (extra ? [path, extra] : [path]).map(path => ({ path, content }));
      let opened = '', scratch = '', diffed = false;
      const result = stageTargetWith(store, settings, edits, {
        create() {
          scratch = join(dir, 'index-');
          if (live) scratch = mkdtempSync(scratch);
          else fs.set(scratch, null);
          return scratch;
        },
        remove(p) {
          assert.ok(!git.exists(join(p, 'index')));
          remove(p);
        },
      }, {
        ...git,
        openSync(path, flags, mode) { opened = path; return git.openSync(path, flags, mode); },
        fstat(fd) {
          const stat = git.fstat(fd);
          return error === changedGroup && opened === join(store, ref) ? { ...stat, gid: stat.gid + 1n } : stat;
        },
        async runCommand(argv, options) {
          if (error === fail && argv.includes('write-tree')) throw fail;
          if (argv.includes('diff-tree')) {
            assert.deepEqual(argv.slice(-16), [...diffArgs, commit, tree, '--']);
            diffed = true;
          }
          return git.runCommand(argv, options);
        },
      });
      if (error) await assert.rejects(result, error);
      else {
        const staged = await result;
        assert.match(staged.tree, /^[0-9a-f]{40}$/);
        assert.deepEqual(staged, { tree, diff: patch });
      }
      assert.equal(diffed, !error);
      if (error === changedGroup) assert.equal(scratch, '');
      else assert.ok(scratch && !git.exists(scratch));
    }
    if (live) {
      const run = async (...args: string[]) => {
        const result = await git.runCommand([executable, `--git-dir=${store}`, ...args], {
          cwd: dir, timeoutMs: 10000, maxOutputBytes: 65536,
          env: { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
        });
        assert.equal(result.code, 0, result.stderr.toString());
        return result.stdout.toString().trim();
      };
      const updated = await run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        'commit-tree', tree, '-p', commit, '-m', 'File to delete');
      await run('update-ref', ref, updated, commit);
      const temporary = {
        create: () => mkdtempSync(join(dir, 'delete-')),
        remove: rmdirSync,
      };
      for (const forbidden of ['private.txt', 'outside.txt']) {
        await assert.rejects(stageTargetWith(store, settings, [{ path: forbidden, content: null }], temporary), denied);
      }
      const deleted = await stageTargetWith(store, settings, [{ path, content: null }], temporary);
      assert.equal(deleted.tree, base);
      assert.match(deleted.diff.toString(), /deleted file mode 100644/);
      assert.match(deleted.diff.toString(), /\+\+\+ \/dev\/null/);
      assert.equal(await run('rev-parse', ref), updated);
    }
  } finally {
    remove(cleanupPath);
    assert.ok(!git.exists(dir));
  }
}

async function completedHistoryCacheScenario(): Promise<void> {
  const store = '/memory/history.git';
  const fs = new Map<string, Buffer | null>([['/memory', null]]);
  for (const p of ['', 'objects', 'refs', 'refs/heads']) fs.set(join(store, p), null);
  const g1Hash = '1'.repeat(64);
  const g2Hash = '2'.repeat(64);
  const missing1 = { 'Goal-Id': 'missing-1', 'Ambition-Id': 'amb', 'Contract-Hash': '3'.repeat(64) };
  const missing2 = { 'Goal-Id': 'missing-2', 'Ambition-Id': 'amb', 'Contract-Hash': '4'.repeat(64) };
  const g1 = { 'Goal-Id': 'goal-1', 'Ambition-Id': 'amb', 'Contract-Hash': g1Hash };
  const g2 = { 'Goal-Id': 'goal-2', 'Ambition-Id': 'amb', 'Contract-Hash': g2Hash };
  const g1Trailers = b(`Goal-Id: goal-1\nAmbition-Id: amb\nContract-Hash: ${g1Hash}\n`);
  const g2Trailers = b(`Goal-Id: goal-2\nAmbition-Id: amb\nContract-Hash: ${g2Hash}\n`);
  const c1Message = b('base\n');
  const c2Message = Buffer.concat([b('Apply goal-1\n\n'), g1Trailers]);
  const c3Message = Buffer.concat([b('Apply goal-2\n\n'), g2Trailers]);
  const c1Body = Buffer.concat([b(`tree ${base}\nauthor A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\n`), c1Message]);
  const c1 = hash('commit', c1Body);
  const c2Body = Buffer.concat([b(`tree ${base}\nparent ${c1}\nauthor A <a@b> 2 +0000\ncommitter A <a@b> 2 +0000\n\n`), c2Message]);
  const c2 = hash('commit', c2Body);
  const c3Body = Buffer.concat([b(`tree ${base}\nparent ${c2}\nauthor A <a@b> 3 +0000\ncommitter A <a@b> 3 +0000\n\n`), c3Message]);
  const c3 = hash('commit', c3Body);
  fs.set(join(store, 'HEAD'), b(`ref: ${ref}\n`));
  fs.set(join(store, ref), b(c3 + '\n'));
  fs.set(join(store, 'config'), b('[core]\nrepositoryformatversion=0\nbare=true\n'));
  const objects = new Map<string, Buffer>([[base, empty], [c1, c1Body], [c2, c2Body], [c3, c3Body]]);
  const trailerBlocks = new Map<string, Buffer>([
    [c1Message.toString(), empty],
    [c2Message.toString(), g1Trailers],
    [c3Message.toString(), g2Trailers],
  ]);
  let fd = '';
  let mtimeNs = 0n;
  let commitReads = 0;
  let trailerReads = 0;
  let storeOpens = 0, configReads = 0;
  let tamperOnStoreOpen: number | undefined;
  let tamperOnCommitId: string | undefined;
  const stat: GitIO['stat'] = p => {
    const data = fs.get(p);
    assert.notEqual(data, undefined);
    return {
      dev: 1n, ino: 1n, uid: 1n, gid: 1n, nlink: 1n,
      mtimeNs: p === join(store, 'HEAD') ? mtimeNs : 0n,
      ctimeNs: 0n,
      mode: data ? 0o100600n : 0o40700n, size: BigInt(data?.length ?? 0),
      isFile: () => !!data, isDirectory: () => data === null,
    };
  };
  const io: GitIO = {
    owner: () => 1n, realpath: p => p, stat, fstat: () => stat(fd), exists: p => fs.has(p),
    openSync(p, flags) { fd = p; if (flags === 'wx') fs.set(p, empty); return 1; },
    closeSync() {},
    readSync: (_, out, at, n) => fs.get(fd)!.copy(out, at, at, at + n),
    writeFileSync(_, data) { fs.set(fd, data); },
    unlinkSync(p) { assert.ok(fs.delete(p)); },
    openDirectory(p) {
      if (p === store && ++storeOpens === tamperOnStoreOpen) mtimeNs += 1n;
      const children = [...fs.keys()].filter(n => dirname(n) === p);
      return { readSync: () => children.length ? { name: basename(children.shift()!) } : null, closeSync() {} };
    },
    async runCommand(argv, options) {
      const config = argv[2] === 'config';
      if (!config) assert.equal(argv[2], `--git-dir=${store}`);
      const [cmd, kind, id] = argv.slice(config ? 2 : argv.lastIndexOf('-c') + 2);
      if (cmd === 'config') {
        configReads++;
        if (options?.stdin?.includes('bare=no')) return { stdout: b('core.bare\nno\0'), stderr: empty, code: 0, signal: null, termination: 'exit' };
        return { stdout: b('core.repositoryformatversion\n0\0core.bare\ntrue\0'), stderr: empty, code: 0, signal: null, termination: 'exit' };
      }
      if (cmd === 'cat-file') {
        if (kind === 'commit') {
          commitReads += 1;
          if (id === tamperOnCommitId) {
            tamperOnCommitId = undefined;
            mtimeNs += 1n;
          }
        }
        const stdout = objects.get(id);
        assert.ok(stdout, argv.join(' '));
        return { stdout, stderr: empty, code: 0, signal: null, termination: 'exit' };
      }
      if (cmd === 'interpret-trailers') {
        trailerReads += 1;
        const stdout = trailerBlocks.get(options?.stdin?.toString() ?? '');
        assert.notEqual(stdout, undefined, argv.join(' '));
        return { stdout: stdout!, stderr: empty, code: 0, signal: null, termination: 'exit' };
      }
      assert.fail(`unexpected command: ${argv.join(' ')}`);
    },
  };

  const pinned = await pinTargetGit(store, () => true, io);
  commitReads = 0;
  trailerReads = 0;

  // Each gate scans twice. An uncached walk needs only the entry and exit gates.
  storeOpens = 0;
  assert.equal(await pinned.completed(missing1), false);
  assert.equal(storeOpens, 4);
  assert.equal(commitReads, 3);
  assert.equal(trailerReads, 3);

  await pinned.revalidate();
  assert.equal(configReads, 1);
  const configFile = join(store, 'config');
  const prior = fs.get(configFile)!;
  fs.set(configFile, b('[core]\nbare=no\n'));
  await assert.rejects(pinned.revalidate(), /unsafe local Git configuration/);
  assert.equal(configReads, 2);
  fs.set(configFile, prior);
  // Second unlanded call for different trailers reuses cached commit reads with zero subprocess reads.
  commitReads = 0;
  trailerReads = 0;
  assert.equal(await pinned.completed(missing2), false);
  assert.equal(commitReads, 0);
  assert.equal(trailerReads, 0);

  // Landed trailers on both tip and ancestor still resolve accurately from cache.
  assert.equal(await pinned.completed(g1), true);
  assert.equal(await pinned.completed(g2), true);
  assert.deepEqual([...await pinned.completedGoals([g1, missing1, g2])], ['goal-2', 'goal-1']);
  assert.deepEqual([...await pinned.completedGoals([g1, { ...g2, 'Contract-Hash': g1Hash }])], ['goal-1']);
  await assert.rejects(pinned.completedGoals([g1, g1]), /duplicate goal/);
  assert.equal(commitReads, 0);
  assert.equal(trailerReads, 0);

  // Tampering between entry gate and exit unchanged(snapshot) is still caught on a cached call.
  storeOpens = 0;
  tamperOnStoreOpen = 3;
  await assert.rejects(pinned.completed(missing1), /repository changed during verified read/);
  assert.equal(commitReads, 0);
  assert.equal(trailerReads, 0);
  tamperOnStoreOpen = undefined;

  await assert.rejects(pinned.revalidate(), { category: 'superseded' });
  // After snapshot changed (mtimeNs was bumped above), cache resets and re-verifies all commits.
  commitReads = 0;
  trailerReads = 0;
  assert.equal(await pinned.completed(missing1), false);
  assert.equal(commitReads, 3);
  assert.equal(trailerReads, 3);

  // Subsequent call under the new snapshot reuses the refreshed cache.
  commitReads = 0;
  trailerReads = 0;
  assert.equal(await pinned.completed(missing2), false);
  assert.equal(commitReads, 0);
  assert.equal(trailerReads, 0);

  // Tampering during a cache miss rejects and does not cache the unverified commit.
  mtimeNs += 1n;
  commitReads = 0;
  trailerReads = 0;
  assert.equal(await pinned.completed(g2), true);
  assert.equal(commitReads, 1);
  assert.equal(trailerReads, 1);
  commitReads = 0;
  trailerReads = 0;
  tamperOnCommitId = c2;
  await assert.rejects(pinned.completed(missing1), /repository changed during verified read/);
  assert.equal(commitReads, 1);
  assert.equal(trailerReads, 0);

  // Even restoring the original fixture timestamp must not resurrect a partial walk.
  mtimeNs -= 1n;
  commitReads = trailerReads = storeOpens = 0;
  tamperOnStoreOpen = 3;
  await assert.rejects(pinned.completed(missing1), /repository changed during verified read/);
  assert.equal(commitReads, 3);
  assert.equal(trailerReads, 3);
  tamperOnStoreOpen = undefined;
  mtimeNs -= 1n;

  // A failed final gate invalidates every entry accumulated during the walk.
  commitReads = 0;
  trailerReads = 0;
  assert.equal(await pinned.completed(g1), true);
  assert.equal(commitReads, 2);
  assert.equal(trailerReads, 2);
}

async function checkRollbackOrder(): Promise<void> {
  const goal = (id: string) => ({ 'Goal-Id': id, 'Ambition-Id': 'amb', 'Contract-Hash': '1'.repeat(64) });
  const trailers = (id: string) => b(`Goal-Id: ${id}\nAmbition-Id: amb\nContract-Hash: ${'1'.repeat(64)}\nAttempt-Id: trial\n`);
  const commits: Record<string, HistoryCommit> = {
    merge: { parents: ['bad', 'undo'], tree: 'base', trailers: empty },
    bad: { parents: ['good'], tree: 'broken', trailers: trailers('repaired') },
    undo: { parents: ['bad'], tree: 'base', trailers: b('Rollback-Of: bad\n') },
    good: { parents: ['earlier'], tree: 'base', trailers: trailers('other') },
    earlier: { parents: [], tree: 'old', trailers: trailers('repaired') },
  };
  const expected = new Map(['repaired', 'other'].map(id => [id, goal(id)]));
  const read = async (id: string) => commits[id];
  assert.deepEqual([...await activeContracts('merge', expected, read)], ['other', 'repaired']);
  commits.earlier.trailers = empty;
  assert.deepEqual([...await activeContracts('merge', expected, read)], ['other']);
  commits.undo.tree = 'unrelated';
  await assert.rejects(activeContracts('merge', expected, read), /did not restore/);
}

export async function validateTargetGitFixture(): Promise<void> {
  await scenario(false);
  await completedHistoryCacheScenario();
  await checkRollbackOrder();
}
export async function runTargetGitFixture(): Promise<void> { await scenario(true); }
