import { strict as assert } from 'node:assert';
import { EngineFailure } from './native_failures.ts';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { isEditableSourcePath, isSourcePath, sourceProfiles } from './native_profile.ts';
import type { SourceLanguage } from './native_profile.ts';

type Provider = 'openai' | 'copilot' | 'claude';

export type Route<P extends Provider = Provider> = Readonly<{
  provider: P;
  model: string;
  effort: string;
}>;

export type RouteOverrides = Readonly<{
  openAiBuilder?: Route<'openai'>;
  copilotBuilder?: Route<'copilot'>;
  claudeBuilder?: Route<'claude'>;
  copilotReviewer?: Route<'copilot'>;
}>;

type Check = Readonly<{ args: readonly string[]; expectedOutput: string }>;

export type Goal = Readonly<{
  approval?: 'auto' | 'human';
  id: string;
  ambitionId: string;
  title: string;
  body: string;
  language: SourceLanguage;
  editableFiles: readonly string[];
  contextFiles: readonly string[];
  checks: readonly Check[];
}>;

export type Queue = Readonly<{
  openAiCallsPerDay: number;
  retryFailedCandidate: boolean;
  openAiBuilder: Route<'openai'>;
  copilotBuilder: Route<'copilot'>;
  claudeBuilder?: Route<'claude'>;
  copilotReviewer: Route<'copilot'>;
  goals: readonly Goal[];
}>;

export type Edit = Readonly<{ path: string; old: string | null; new: string }> | Readonly<{ path: string; delete: true }>;
type Fields = Record<string, unknown>;
const { root } = sourceProfiles.typescript;
const maxDocumentBytes = 1024 * 1024;
const maxSourceBytes = 256 * 1024;
const maxPaths = 64;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function invalid(detail: string): never {
  throw new Error(`Invalid native contract: ${detail}`);
}

function clean(value: string, limit: number, label: string): string {
  if (value.includes('\0') || value.includes('\uFEFF') || /[\uD800-\uDFFF]/u.test(value) || Buffer.byteLength(value) > limit) {
    invalid(`${label} contains invalid text or exceeds its byte limit`);
  }
  return value;
}

function decode(raw: Buffer, limit: number, label: string): string {
  if (raw.length > limit) invalid(`${label} exceeds its byte limit`);
  let value: string;
  try {
    value = decoder.decode(raw);
  } catch (error) {
    throw new Error(`Invalid native contract: ${label} is not UTF-8`, { cause: error });
  }
  if (!Buffer.from(value, 'utf8').equals(raw)) invalid(`${label} is not canonical UTF-8`);
  return clean(value, limit, label);
}

export function unwrapJsonFence(raw: string): string {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  if (!match || /^```/m.test(match[1])) return raw;
  return match[1];
}

export function parseJson(source: string): unknown {
  if (typeof source !== 'string') invalid('expected JSON text but received a non-string value');
  if (source.trim() === '') invalid('expected JSON value but received empty text');
  clean(source, maxDocumentBytes, 'JSON');
  let next = 0;
  const stringToken = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const primitive = /(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/y;
  const whitespace = /[ \t\r\n]*/y;

  function skip(): void {
    whitespace.lastIndex = next;
    whitespace.exec(source);
    next = whitespace.lastIndex;
  }

  function string(): string {
    stringToken.lastIndex = next;
    const match = stringToken.exec(source);
    if (!match) invalid('malformed JSON string');
    next = stringToken.lastIndex;
    return clean(JSON.parse(match[0]), maxDocumentBytes, 'JSON string');
  }

  function value(depth: number): unknown {
    if (depth > 32) invalid('JSON nesting exceeds its limit');
    skip();
    const token = source[next];
    if (token === '"') return string();
    if (token === '[' || token === '{') {
      next++;
      skip();
      const end = token === '[' ? ']' : '}';
      const items: unknown[] = [];
      const fields: Fields = Object.create(null);
      if (source[next] !== end) {
        while (true) {
          if (token === '{') {
            const key = string();
            if (Object.hasOwn(fields, key)) invalid(`duplicate JSON key ${JSON.stringify(key)}`);
            skip();
            if (source[next++] !== ':') invalid('expected JSON colon');
            fields[key] = value(depth + 1);
          } else {
            items.push(value(depth + 1));
          }
          skip();
          if (source[next] === end) break;
          if (source[next++] !== ',') invalid('expected JSON separator');
          skip();
        }
      }
      next++;
      return token === '[' ? items : fields;
    }
    primitive.lastIndex = next;
    const match = primitive.exec(source);
    if (!match) invalid('expected JSON value');
    next = primitive.lastIndex;
    return JSON.parse(match[0]);
  }

  const result = value(0);
  skip();
  if (next !== source.length) invalid('trailing JSON data');
  return result;
}

export function parseContractJson(source: unknown, label: string): unknown {
  try {
    return parseJson(source as string);
  } catch (error) {
    const detail = error instanceof Error ? error.message.replace(/^Invalid native contract: /, '') : String(error);
    throw new Error(`Invalid native contract: ${label} JSON: ${detail}`, { cause: error });
  }
}

export function stringifyContractJson(value: unknown, label: string, space?: number): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(value, null, space);
  } catch (error) {
    throw new Error(`Invalid native contract: ${label} is not JSON serializable`, { cause: error });
  }
  if (typeof text !== 'string') invalid(`${label} is not a JSON value`);
  return text;
}

function object(input: unknown, required: readonly string[], optional: readonly string[] = []): Fields {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) invalid('expected an object');
  const fields = input as Fields;
  for (const key of required) if (!Object.hasOwn(fields, key)) invalid(`missing field ${key}`);
  for (const key of Object.keys(fields)) if (!required.includes(key) && !optional.includes(key)) invalid(`unexpected field ${key}`);
  return fields;
}

function array(input: unknown, min: number, max: number, label: string): readonly unknown[] {
  if (!Array.isArray(input) || input.length < min || input.length > max) invalid(`invalid ${label} count`);
  return input;
}

function text(input: unknown, limit: number, label: string, allowEmpty = false): string {
  if (typeof input !== 'string' || (!allowEmpty && !input.trim())) invalid(`expected ${label} text`);
  return clean(input, limit, label);
}

function sourceLanguage(input: unknown): SourceLanguage {
  if (input !== 'typescript' && input !== 'go') invalid('expected typescript or go language');
  return input;
}

function path(language: SourceLanguage, input: unknown): string {
  const value = text(input, 256, 'path');
  if (!isSourcePath(language, value)) {
    invalid(`out-of-scope path ${JSON.stringify(value)}`);
  }
  return value;
}

function paths(language: SourceLanguage, input: unknown, min: number, seen: Set<string>, editable: boolean): readonly string[] {
  return Object.freeze(array(input, min, maxPaths, 'path').map(item => {
    const value = path(language, item);
    const folded = value.toLowerCase();
    if (seen.has(folded)) invalid(`overlapping or case-aliased path ${value}`);
    if (editable && !isEditableSourcePath(language, value)) invalid(`protected path ${value}`);
    seen.add(folded);
    return value;
  }));
}

export function parseRoute<P extends Provider>(input: unknown, provider: P): Route<P> {
  const fields = object(input, ['provider', 'model', 'effort']);
  if (fields.provider !== provider) invalid(`expected ${provider} provider`);
  return Object.freeze({ provider, model: text(fields.model, 128, 'model'), effort: text(fields.effort, 64, 'effort') });
}

export function parseRouteOverrides(input: unknown): RouteOverrides {
  const fields = object(input, [], ['openAiBuilder', 'copilotBuilder', 'claudeBuilder', 'copilotReviewer']);
  return Object.freeze({
    ...(Object.hasOwn(fields, 'openAiBuilder') ? { openAiBuilder: parseRoute(fields.openAiBuilder, 'openai') } : {}),
    ...(Object.hasOwn(fields, 'copilotBuilder') ? { copilotBuilder: parseRoute(fields.copilotBuilder, 'copilot') } : {}),
    ...(Object.hasOwn(fields, 'claudeBuilder') ? { claudeBuilder: parseRoute(fields.claudeBuilder, 'claude') } : {}),
    ...(Object.hasOwn(fields, 'copilotReviewer') ? { copilotReviewer: parseRoute(fields.copilotReviewer, 'copilot') } : {}),
  });
}

export function readGoalApproval(value: unknown): 'auto' | 'human' | undefined {
  if (value === undefined || value === 'auto' || value === 'human') return value;
  if (value === 'required') return 'human';
  return invalid('approval must be auto or required');
}

function readGoal(input: unknown): Goal {
  const fields = object(input, ['id', 'ambitionId', 'title', 'body', 'editableFiles', 'contextFiles', 'checks'], ['language', 'approval']);
  const language = sourceLanguage(fields.language === undefined ? 'typescript' : fields.language);
  const approval = readGoalApproval(fields.approval);
  const seen = new Set<string>();
  return Object.freeze({
    id: text(fields.id, 128, 'id'),
    ambitionId: text(fields.ambitionId, 128, 'ambitionId'),
    title: text(fields.title, 512, 'title'),
    body: text(fields.body, 64 * 1024, 'body'),
    language, ...(approval ? { approval } : {}),
    editableFiles: paths(language, fields.editableFiles, 1, seen, true),
    contextFiles: paths(language, fields.contextFiles, 0, seen, false),
    checks: Object.freeze(array(fields.checks, 1, 32, 'check').map(input => {
      const check = object(input, ['args', 'expectedOutput']);
      const args = Object.freeze(array(check.args, 0, 32, 'argument').map(arg => text(arg, 1024, 'argument', true)));
      return Object.freeze({ args, expectedOutput: text(check.expectedOutput, 16 * 1024, 'expected output', true) });
    })),
  });
}

export function parseQueue(raw: Buffer, allowEmpty = false): Queue {
  const fields = object(parseContractJson(decode(raw, maxDocumentBytes, 'queue'), 'queue'), [
    'openAiCallsPerDay', 'openAiBuilder', 'copilotBuilder', 'copilotReviewer', 'goals',
  ], ['retryFailedCandidate', 'claudeBuilder']);
  const { openAiCallsPerDay } = fields;
  if (typeof openAiCallsPerDay !== 'number' || !Number.isInteger(openAiCallsPerDay) || openAiCallsPerDay < 0 || openAiCallsPerDay > 10) {
    invalid('openAiCallsPerDay must be an integer from 0 to 10');
  }
  const retryFailedCandidate = fields.retryFailedCandidate === undefined ? false : fields.retryFailedCandidate;
  if (typeof retryFailedCandidate !== 'boolean') invalid('retryFailedCandidate must be boolean');
  const openAiBuilder = parseRoute(fields.openAiBuilder, 'openai');
  const copilotBuilder = parseRoute(fields.copilotBuilder, 'copilot');
  const claudeBuilder = Object.hasOwn(fields, 'claudeBuilder') ? parseRoute(fields.claudeBuilder, 'claude') : undefined;
  const copilotReviewer = parseRoute(fields.copilotReviewer, 'copilot');
  if (copilotBuilder.model.trim().toLowerCase() === copilotReviewer.model.trim().toLowerCase()) invalid('Copilot models must be distinct');
  const ids = new Set<string>();
  const spellings = new Map<string, string>();
  const goals = Object.freeze(array(fields.goals, allowEmpty ? 0 : 1, 128, 'goal').map(input => {
    const goal = readGoal(input);
    const id = goal.id.toLowerCase();
    if (ids.has(id)) invalid(`duplicate goal ${goal.id}`);
    ids.add(id);
    for (const value of [...goal.editableFiles, ...goal.contextFiles]) {
      const folded = value.toLowerCase();
      const first = spellings.get(folded);
      if (first === undefined) spellings.set(folded, value);
      else if (first !== value) invalid(`case-aliased path ${value}; first spelling was ${first}`);
    }
    return goal;
  }));
  return Object.freeze({
    openAiCallsPerDay, retryFailedCandidate, openAiBuilder, copilotBuilder,
    ...(claudeBuilder ? { claudeBuilder } : {}), copilotReviewer, goals,
  });
}

export function planEdits(goal: Goal, reply: string, originals: ReadonlyMap<string, Buffer>): ReadonlyMap<string, Buffer | null> {
  const proposal = object(parseContractJson(unwrapJsonFence(reply), 'edit proposal'), ['edits']);
  const language = sourceLanguage(goal.language);
  const authorized = new Set(paths(language, goal.editableFiles, 1, new Set(), true));
  const items = array(proposal.edits, 0, maxPaths, 'edit');
  if (!items.length) throw new EngineFailure('no-change', 'Builder returned no edits');
  const edits = items.map((input): Edit => {
    const deleting = input !== null && typeof input === 'object' && Object.hasOwn(input, 'delete');
    const fields = object(input, deleting ? ['path', 'delete'] : ['path', 'old', 'new']);
    const target = path(language, fields.path);
    if (!authorized.has(target)) invalid(`unauthorized edit path ${target}`);
    if (deleting) {
      if (fields.delete !== true) invalid(`delete must be true for ${target}`);
      return Object.freeze({ path: target, delete: true });
    }
    const old = fields.old === null ? null : text(fields.old, maxSourceBytes, 'old', true);
    if (old === '') invalid(`empty old text for ${target}`);
    const replacement = text(fields.new, maxSourceBytes, 'new', true);
    if ((old === null && replacement === '') || (old === replacement && items.length > 1)) invalid(`no-op edit for ${target}`);
    return Object.freeze({ path: target, old, new: replacement });
  });

  type Splice = { start: number; end: number; replacement: Buffer };
  const groups = new Map<string, { original: Buffer; splices: Splice[] }>();
  const planned = new Map<string, Buffer | null>();
  const originalNames = new Map<string, string>();
  for (const name of originals.keys()) {
    const folded = name.toLowerCase();
    if (originalNames.has(folded)) invalid(`case-aliased original ${name}`);
    originalNames.set(folded, name);
  }
  for (const edit of edits) {
    const name = originalNames.get(edit.path.toLowerCase());
    if (name !== undefined && name !== edit.path) invalid(`case-aliased edit path ${edit.path}`);
    const original = originals.get(edit.path);
    let group = groups.get(edit.path);
    if (planned.has(edit.path) || ('delete' in edit && group)) invalid(`conflicting edits for ${edit.path}`);
    if ('delete' in edit) {
      if (original === undefined) invalid(`missing original for ${edit.path}`);
      planned.set(edit.path, null);
      continue;
    }
    if (edit.old === null) {
      if (original !== undefined || group) invalid(`creation requires a unique absent path: ${edit.path}`);
      groups.set(edit.path, { original: Buffer.alloc(0), splices: [{ start: 0, end: 0, replacement: Buffer.from(edit.new) }] });
      continue;
    }
    if (original === undefined) invalid(`missing original for ${edit.path}`);
    if (!group) {
      decode(original, maxSourceBytes, edit.path);
      group = { original, splices: [] };
      groups.set(edit.path, group);
    }
    const needle = Buffer.from(edit.old);
    const start = original.indexOf(needle);
    if (start < 0 || original.indexOf(needle, start + 1) !== -1) invalid(`old text must match exactly once in ${edit.path}`);
    group.splices.push({ start, end: start + needle.length, replacement: Buffer.from(edit.new) });
  }

  for (const [target, { original, splices }] of groups) {
    const chunks: Buffer[] = [];
    let cursor = 0;
    let length = original.length;
    for (const splice of splices.sort((a, b) => a.start - b.start)) {
      if (splice.start < cursor) invalid(`overlapping edits in ${target}`);
      chunks.push(original.subarray(cursor, splice.start), splice.replacement);
      cursor = splice.end;
      length += splice.replacement.length - (splice.end - splice.start);
    }
    if (length === 0) invalid(`use an explicit delete operation for ${target}`);
    if (length > maxSourceBytes) invalid(`result exceeds source byte limit for ${target}`);
    chunks.push(original.subarray(cursor));
    const result = Buffer.concat(chunks, length);
    if (result.equals(original)) {
      if (groups.size === 1 && !planned.size) throw new EngineFailure('no-change', `Builder returned a no-op result for ${target}`);
      invalid(`no-op result for ${target}`);
    }
    planned.set(target, result);
  }
  return planned;
}

export function goalHash(goal: Goal): string {
  return createHash('sha256').update(JSON.stringify({
    id: goal.id,
    ambitionId: goal.ambitionId,
    body: goal.body,
    language: goal.language,
    editableFiles: goal.editableFiles,
    contextFiles: goal.contextFiles,
    checks: goal.checks.map(({ args, expectedOutput }) => ({ args, expectedOutput })),
  }), 'utf8').digest('hex');
}

export function targetGoalHash(goal: Omit<Goal, 'language'>): string {
  const { id, ambitionId, title, body, editableFiles, contextFiles, checks } = goal;
  return createHash('sha256').update(JSON.stringify({
    id, ambitionId, title, body, editableFiles, contextFiles,
    checks: checks.map(({ args, expectedOutput }) => ({ args, expectedOutput })),
  }), 'utf8').digest('hex');
}

export function validateContractsFixture(): void {
  const target = `${root}example.ts`;
  const alias = `${root}Example.ts`;
  const goRoot = sourceProfiles.go.root;
  assert.equal(sourceProfiles.go.entry, 'main.go');
  for (const [language, prefix, extension, otherPath] of [
    ['typescript', root, '.ts', `${goRoot}example.go`],
    ['go', goRoot, '.go', target],
  ] as const) {
    const example = `${prefix}example${extension}`;
    const atLimit = `${prefix}${'a'.repeat(256 - prefix.length - extension.length)}${extension}`;
    for (const valid of [example, atLimit]) {
      assert.ok(isSourcePath(language, valid), valid);
      assert.ok(isEditableSourcePath(language, valid), valid);
    }
    for (const invalidPath of [
      otherPath, `${prefix}example${language === 'go' ? '.ts' : '.go'}`,
      example.replace('Maxxing/', 'maxxing/'), `${prefix}example${extension.toUpperCase()}`,
      `${prefix}../example${extension}`, `${prefix}sub/example${extension}`, `${prefix}sub\\example${extension}`,
      `${example}\n`, `${prefix}example\n${extension}`, `${prefix}${extension}`,
      `${prefix}caf\u00e9${extension}`, `${atLimit.slice(0, -extension.length)}a${extension}`,
    ]) {
      assert.equal(isSourcePath(language, invalidPath), false, JSON.stringify(invalidPath));
      assert.equal(isEditableSourcePath(language, invalidPath), false, JSON.stringify(invalidPath));
    }
    const fixture = `${prefix}sampleFiXtUrE${extension}`;
    assert.ok(isSourcePath(language, fixture));
    assert.equal(isEditableSourcePath(language, fixture), false);
  }
  for (const entry of [`${root}main.ts`, `${root}MAIN.ts`]) {
    assert.ok(isSourcePath('typescript', entry));
    assert.equal(isEditableSourcePath('typescript', entry), false);
  }
  assert.ok(isSourcePath('go', `${goRoot}main.go`));
  assert.ok(isEditableSourcePath('go', `${goRoot}main.go`));
  const manifest = {
    openAiCallsPerDay: 0,
    openAiBuilder: { provider: 'openai', model: 'openai-fixture', effort: 'low' },
    copilotBuilder: { provider: 'copilot', model: 'builder-fixture', effort: 'low' },
    copilotReviewer: { provider: 'copilot', model: 'reviewer-fixture', effort: 'low' },
    goals: [{ id: 'example', ambitionId: 'native', title: 'Display title', body: 'Replace café', editableFiles: [target], contextFiles: [], checks: [{ args: ['--version'], expectedOutput: 'ok' }] }],
  };
  const raw = JSON.stringify(manifest);
  const queue = parseQueue(Buffer.from(raw, 'utf8'));
  assert.equal(Object.hasOwn(queue, 'claudeBuilder'), false);
  const claudeBuilder = { provider: 'claude', model: 'claude-fixture', effort: 'low' };
  const withClaude = (builder: unknown) => parseQueue(Buffer.from(JSON.stringify({ ...manifest, claudeBuilder: builder })));
  assert.deepEqual(withClaude(claudeBuilder), { ...queue, claudeBuilder });
  for (const [field, value, error] of [
    ['provider', 'copilot', /expected claude provider/],
    ['provider', 'openai', /expected claude provider/],
    ['model', ' ', /expected model text/],
    ['model', 'm'.repeat(129), /model contains invalid text or exceeds its byte limit/],
    ['effort', 1, /expected effort text/],
    ['effort', 'e'.repeat(65), /effort contains invalid text or exceeds its byte limit/],
  ] as const) {
    assert.throws(() => withClaude({ ...claudeBuilder, [field]: value }), error);
  }
  assert.throws(() => withClaude(null), /expected an object/);
  const goal = queue.goals[0];
  assert.equal(queue.retryFailedCandidate, false);
  assert.equal(goal.body, 'Replace café');
  assert.ok(Object.isFrozen(goal.checks[0].args));
  const expectedHash = createHash('sha256').update('{"id":"example","ambitionId":"native","body":"Replace café","language":"typescript","editableFiles":["implementations/typescript/src/Maxxing/example.ts"],"contextFiles":[],"checks":[{"args":["--version"],"expectedOutput":"ok"}]}', 'utf8').digest('hex');
  assert.equal(goalHash(goal), expectedHash);
  const withGoal = (overrides: Record<string, unknown>) => parseQueue(Buffer.from(JSON.stringify({
    ...manifest,
    goals: [{ ...manifest.goals[0], ...overrides }],
  }))).goals[0];
  const explicitTypeScript = withGoal({ language: 'typescript' });
  assert.deepEqual(explicitTypeScript, goal);
  assert.equal(goalHash(explicitTypeScript), expectedHash);
  const goEntry = `${goRoot}${sourceProfiles.go.entry}`;
  const goGoal = withGoal({ language: 'go', editableFiles: [goEntry] });
  assert.equal(goGoal.language, 'go');
  assert.notEqual(goalHash(goGoal), expectedHash);
  assert.notEqual(goalHash(goGoal), goalHash({ ...goGoal, language: 'typescript' }));
  const goSource = 'package main\n';
  assert.deepEqual(planEdits(goGoal, JSON.stringify({ edits: [{ path: goEntry, old: null, new: goSource }] }), new Map()),
    new Map([[goEntry, Buffer.from(goSource)]]));
  assert.throws(() => planEdits(goGoal, JSON.stringify({ edits: [{ path: target, old: null, new: goSource }] }), new Map()), /out-of-scope/);
  assert.throws(() => withGoal({ language: 'rust' }), /language/);
  assert.throws(() => withGoal({ language: 'go' }), /out-of-scope/);
  assert.throws(() => withGoal({ editableFiles: [goEntry] }), /out-of-scope/);
  assert.throws(() => withGoal({ language: 'go', editableFiles: [goEntry], contextFiles: [target] }), /out-of-scope/);
  assert.throws(() => withGoal({ language: 'go', editableFiles: [`${goRoot}example.ts`] }), /out-of-scope/);
  assert.throws(() => withGoal({ language: 'go', editableFiles: [goEntry], contextFiles: [`${goRoot}Main.go`] }), /case-aliased/);
  assert.throws(() => withGoal({ language: 'go', editableFiles: [`${goRoot}sampleFixture.go`] }), /protected/);
  assert.throws(() => withGoal({ editableFiles: [`${root}MAIN.ts`] }), /protected/);
  assert.equal(goalHash(parseQueue(Buffer.from(raw.replace('Display title', 'Renamed').replace('openai-fixture', 'another-model'))).goals[0]), expectedHash);
  assert.throws(() => parseQueue(Buffer.from(raw.replace('"contextFiles":[]', `"contextFiles":[${JSON.stringify(alias)}]`))), /case-aliased/);
  const nextGoal = (editableFiles: string[], contextFiles: string[] = []) => parseQueue(Buffer.from(JSON.stringify({
    ...manifest,
    goals: [manifest.goals[0], { ...manifest.goals[0], id: 'second', editableFiles, contextFiles }],
  })));
  assert.throws(() => nextGoal([alias]), /case-aliased/);
  assert.throws(() => nextGoal([`${root}other.ts`], [alias]), /case-aliased/);
  assert.deepEqual(nextGoal([target]).goals.map(item => [item.id, item.editableFiles]), [
    ['example', [target]], ['second', [target]],
  ]);
  assert.throws(() => parseQueue(Buffer.from(raw.replace('"id":"example"', '"id":"example","\\u0069d":"alias"'))), /duplicate JSON key/);
  assert.throws(() => parseQueue(Buffer.from(raw.replace('café', '\\ud800'))), /invalid text/);
  const originals = new Map([[target, Buffer.from('café → fin\n')]]);
  const proposal = (...edits: Edit[]) => JSON.stringify({ edits });
  const first = { path: target, old: 'café', new: '茶' };
  const second = { path: target, old: 'fin', new: '終' };
  const deletion = { path: target, delete: true };
  const deleteProposal = (edits: unknown[]) => JSON.stringify({ edits });
  assert.deepEqual(planEdits(goal, deleteProposal([deletion]), originals), new Map([[target, null]]));
  assert.throws(() => planEdits(goal, deleteProposal([deletion]), new Map()), /missing original/);
  for (const edits of [[deletion, deletion], [first, deletion], [deletion, first]]) {
    assert.throws(() => planEdits(goal, deleteProposal(edits), originals), /conflicting/);
  }
  for (const edit of [{ ...deletion, delete: false }, { ...deletion, old: null, new: '' }]) {
    assert.throws(() => planEdits(goal, deleteProposal([edit]), originals));
  }
  for (const forbidden of [`${root}main.ts`, `${root}sampleFixture.ts`, `${root}../outside.ts`, `${root}other.ts`]) {
    assert.throws(() => planEdits(goal, deleteProposal([{ ...deletion, path: forbidden }]), originals), /protected|out-of-scope|unauthorized/);
  }
  const expected = new Map([[target, Buffer.from('茶 → 終\n')]]);
  assert.deepEqual(planEdits(goal, proposal(second, first), originals), expected);
  assert.deepEqual(planEdits(goal, proposal(first, second), originals), expected);
  assert.throws(() => planEdits(goal, proposal(first, first), originals), /overlapping/);
  assert.throws(() => planEdits(goal, proposal({ ...first, new: first.old }), originals), /no-op/);
  assert.throws(() => planEdits(goal, proposal({ ...first, path: `${root}other.ts` }), originals), /unauthorized/);
  assert.throws(() => planEdits(goal, proposal(first), new Map([[target, Buffer.from([0xc0, 0xaf])]])), /not UTF-8/);

  const bareProposal = proposal(first, second);
  assert.equal(unwrapJsonFence(bareProposal), bareProposal);
  assert.equal(unwrapJsonFence(`\`\`\`json\n${bareProposal}\n\`\`\``), bareProposal);
  assert.equal(unwrapJsonFence(`\`\`\`\n${bareProposal}\n\`\`\``), bareProposal);
  assert.equal(unwrapJsonFence(`  \n\`\`\`json  \r\n${bareProposal}\r\n\`\`\`\n  `), bareProposal);
  assert.deepEqual(planEdits(goal, `\`\`\`json\n${bareProposal}\n\`\`\``, originals), expected);
  assert.deepEqual(planEdits(goal, `\`\`\`\n${bareProposal}\n\`\`\``, originals), expected);
  for (const invalidFenced of [
    `Here is the edit:\n\`\`\`json\n${bareProposal}\n\`\`\``,
    `\`\`\`json\n${bareProposal}\n\`\`\`\nDone.`,
    `\`\`\`json\n${bareProposal}\n\`\`\` trailing`,
    `\`\`\`ts\n${bareProposal}\n\`\`\``,
    `\`\`\`json\n${bareProposal}\n\`\`\`\n\`\`\`json\n${bareProposal}\n\`\`\``,
    `\`\`\`json\n${bareProposal}`,
  ]) {
    assert.equal(unwrapJsonFence(invalidFenced), invalidFenced);
    assert.throws(() => planEdits(goal, invalidFenced, originals), /Invalid native contract/);
  }
}
