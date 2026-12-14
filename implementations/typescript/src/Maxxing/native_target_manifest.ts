import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { TextDecoder } from 'node:util';
import { parseJson, readGoalApproval } from './native_contracts.ts';
import type { Goal, Queue, Route } from './native_contracts.ts';
import { pathAllowed } from './native_target.ts';
import type { TargetSettings } from './native_target.ts';

export type TargetGoal = Omit<Goal, 'language'> & { readonly dependsOn?: readonly string[] };
export type TargetQueue = Readonly<Omit<Queue, 'goals'> & { goals: readonly TargetGoal[] }>;

type Fields = Record<string, unknown>;
const maxDocumentBytes = 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function invalid(detail: string): never {
  throw new Error(`Invalid native contract: ${detail}`);
}

function decode(raw: Buffer): string {
  if (raw.length > maxDocumentBytes) invalid('queue exceeds its byte limit');
  let value: string;
  try {
    value = decoder.decode(raw);
  } catch (error) {
    throw new Error('Invalid native contract: queue is not UTF-8', { cause: error });
  }
  if (!Buffer.from(value, 'utf8').equals(raw)) invalid('queue is not canonical UTF-8');
  if (value.includes('\0') || value.includes('\uFEFF')) invalid('queue contains invalid text or exceeds its byte limit');
  return value;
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
  if (Buffer.byteLength(input) > limit) invalid(`${label} contains invalid text or exceeds its byte limit`);
  return input;
}

function identifier(input: unknown, label: string): string {
  if (typeof input !== 'string' || input.length > 256 || !/^[A-Za-z0-9]/.test(input) || /[^A-Za-z0-9._-]/.test(input)) {
    throw new Error('Invalid trailer identifier');
  }
  return text(input, 128, label);
}

function route<P extends 'openai' | 'copilot' | 'claude'>(input: unknown, provider: P): Route<P> {
  const fields = object(input, ['provider', 'model', 'effort']);
  if (fields.provider !== provider) invalid(`expected ${provider} provider`);
  return Object.freeze({ provider, model: text(fields.model, 128, 'model'), effort: text(fields.effort, 64, 'effort') });
}

export function parseTargetGoal(input: unknown, settings: TargetSettings,
  pathRules: TargetSettings = { ...settings, editable: ['**'], protected: [] }): TargetGoal {
  const fields = object(input, ['id', 'ambitionId', 'title', 'body', 'editableFiles', 'contextFiles', 'checks'], ['approval', 'dependsOn']);
  const approval = readGoalApproval(fields.approval);
  const dependsOn = fields.dependsOn === undefined ? undefined :
    Object.freeze([...new Set(array(fields.dependsOn, 0, 128, 'dependency').map(item => identifier(item, 'dependsOn')))]);
  const seen = new Set<string>();

  function paths(input: unknown, editable: boolean): readonly string[] {
    return Object.freeze(array(input, editable ? 1 : 0, 64, 'path').map(item => {
      const value = text(item, 256, 'path');
      if (!pathAllowed(pathRules, value)) invalid(`out-of-scope path ${JSON.stringify(value)}`);
      const folded = value.toLowerCase();
      if (seen.has(folded)) invalid(`overlapping or case-aliased path ${value}`);
      if (editable && !pathAllowed(settings, value)) invalid(`protected path ${value}`);
      seen.add(folded);
      return value;
    }));
  }

  return Object.freeze({
    id: identifier(fields.id, 'id'),
    ambitionId: identifier(fields.ambitionId, 'ambitionId'),
    title: text(fields.title, 512, 'title'),
    body: text(fields.body, 64 * 1024, 'body'),
    ...(approval ? { approval } : {}),
    ...(dependsOn ? { dependsOn } : {}),
    editableFiles: paths(fields.editableFiles, true),
    contextFiles: paths(fields.contextFiles, false),
    checks: Object.freeze(array(fields.checks, 1, 32, 'check').map(input => {
      const check = object(input, ['args', 'expectedOutput']);
      const args = Object.freeze(array(check.args, 0, 32, 'argument').map(arg => text(arg, 1024, 'argument', true)));
      return Object.freeze({ args, expectedOutput: text(check.expectedOutput, 16 * 1024, 'expected output', true) });
    })),
  });
}

export function parseTargetQueue(raw: Buffer, settings: TargetSettings, allowEmpty = false): TargetQueue {
  const fields = object(parseJson(decode(raw)), [
    'openAiCallsPerDay', 'openAiBuilder', 'copilotBuilder', 'copilotReviewer', 'goals',
  ], ['retryFailedCandidate', 'claudeBuilder']);
  const { openAiCallsPerDay } = fields;
  if (typeof openAiCallsPerDay !== 'number' || !Number.isInteger(openAiCallsPerDay) || openAiCallsPerDay < 0 || openAiCallsPerDay > 10) {
    invalid('openAiCallsPerDay must be an integer from 0 to 10');
  }
  const retryFailedCandidate = fields.retryFailedCandidate === undefined ? false : fields.retryFailedCandidate;
  if (typeof retryFailedCandidate !== 'boolean') invalid('retryFailedCandidate must be boolean');
  const openAiBuilder = route(fields.openAiBuilder, 'openai');
  const copilotBuilder = route(fields.copilotBuilder, 'copilot');
  const copilotReviewer = route(fields.copilotReviewer, 'copilot');
  const claudeBuilder = fields.claudeBuilder === undefined ? undefined : route(fields.claudeBuilder, 'claude');
  if (copilotBuilder.model.trim().toLowerCase() === copilotReviewer.model.trim().toLowerCase()) invalid('Copilot models must be distinct');
  const pathRules = { ...settings, editable: ['**'], protected: [] };
  const ids = new Set<string>();
  const spellings = new Map<string, string>();
  const parsedGoals = array(fields.goals, allowEmpty ? 0 : 1, 128, 'goal').map(input => {
    const goal = parseTargetGoal(input, settings, pathRules);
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
  });
  const declared = new Map(parsedGoals.map(goal => [goal.id.toLowerCase(), goal.id]));
  const goals = Object.freeze(parsedGoals.map(goal => {
    if (!goal.dependsOn) return goal;
    const resolved = goal.dependsOn.map(dependency => {
      const canonical = declared.get(dependency.toLowerCase());
      if (canonical === undefined) invalid(`goal ${goal.id} depends on unknown goal ${dependency}`);
      if (canonical === goal.id) invalid(`goal ${goal.id} depends on itself`);
      return canonical;
    });
    return Object.freeze({ ...goal, dependsOn: Object.freeze([...new Set(resolved)]) });
  }));
  return Object.freeze({ openAiCallsPerDay, retryFailedCandidate, openAiBuilder, copilotBuilder, copilotReviewer, goals,
    ...(claudeBuilder && { claudeBuilder }) });
}

function within(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === '' || (suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

// The store path comes from the pinned repository.
export function checkTargetStoragePaths(store: string, statePath: string): string {
  const state = resolve(statePath);
  if (within(store, state) || within(state, store)) throw new Error('State and store overlap');
  const parent = dirname(state);
  if (realpathSync.native(parent) !== parent ||
      (lstatSync(state, { throwIfNoEntry: false }) !== undefined && realpathSync.native(state) !== state)) {
    throw new Error('State path is not canonical');
  }
  return state;
}

export function withTargetSnapshot<T>(store: string, state: string, create: (root: string) => T, temporaryRoot = tmpdir()): T {
  const root = realpathSync.native(temporaryRoot);
  if (within(store, root) || within(state, root)) throw new Error('Temporary root overlaps protected storage');
  return create(root);
}
