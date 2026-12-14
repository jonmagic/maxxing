import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTargetSettings } from './native_target.ts';
import { checkTargetStoragePaths, parseTargetQueue, withTargetSnapshot } from './native_target_manifest.ts';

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
