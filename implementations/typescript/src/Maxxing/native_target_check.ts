import assert from 'node:assert/strict';
import { parseTargetSettings, pathAllowed, type TargetSettings } from './native_target.ts';

const base = {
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
  const settings = accepts(base);
  assert.equal(Object.hasOwn(settings, 'dependencies'), false);
  const all = accepts({ ...base, branch: '@', editable: ['**'], protected: [],
    checks: [['check']], health: [['health']], landing: 'pr' });
  const sequence = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
  accepts({
    ...base,
    branch: 'topic./unicode-é]',
    editable: sequence(64, 'edit'),
    protected: sequence(64, 'protect'),
    checks: sequence(16, './check').map(exe => [exe, ...sequence(31, 'check arg ')]),
    health: sequence(16, 'health').map(exe => [exe, ...sequence(31, 'health arg ')]),
  });

  const json = JSON.stringify(base);
  const bytes = Buffer.from(json);
  const position = bytes.indexOf('release');
  const malformed = Buffer.concat([bytes.subarray(0, position), Buffer.from([0xc3, 0x28]), bytes.subarray(position)]);
  rejects(malformed, 'malformed UTF-8 inside a string');
  rejects(Buffer.from(json.slice(0, -1)), 'malformed JSON');
  rejects(Buffer.from(json + '\n{}'), 'trailing JSON document');
  rejects(Buffer.from(json + 'x'), 'trailing non-JSON text');
  for (const [member, value] of Object.entries(base)) {
    const missing: Record<string, unknown> = { ...base };
    delete missing[member];
    rejects(encode(missing), `missing ${member}`);
    rejects(Buffer.from(`${json.slice(0, -1)},${JSON.stringify(member)}:${JSON.stringify(value)}}`), `duplicate ${member}`);
  }
  rejects(Buffer.from(json.replace('"branch":', '"\\u0062ranch":').slice(0, -1) + ',"branch":"other"}'), 'escaped duplicate');
  rejects(encode({ ...base, extra: true }), 'unknown member');
  rejects(Buffer.from(json.replace('"branch":', '"__proto__":')), 'unknown member replacing a required member');

  for (const root of [null, [], 'settings', 1, true]) rejects(encode(root), 'non-object root');
  function rejectField(field: keyof TargetSettings, value: unknown, label: string): void {
    rejects(encode({ ...base, [field]: value }), `${field}: ${label}`);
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
  accepts({ ...base, dependencies: [] });
  accepts({ ...base, dependencies: maxDependencies });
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
