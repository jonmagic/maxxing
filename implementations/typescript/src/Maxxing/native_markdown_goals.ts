import { createHash } from 'node:crypto';
import { constants, closeSync, lstatSync, openSync, readdirSync, readFileSync, writeSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Goal } from './native_contracts.ts';
import type { SourceLanguage } from './native_profile.ts';
import type { TargetGoal } from './native_target_manifest.ts';
import { ensurePrivateDirectory, hasCode, isGoalId, repoPathProblem } from './native_operator_state.ts';

// A goal file is YAML-like frontmatter between `---` lines followed by a Markdown body that describes the work.
export type ApprovalMode = 'auto' | 'human';

export type MarkdownGoalInput = Readonly<{
  id: string;
  title: string;
  body: string;
  priority?: number;
  dependsOn?: readonly string[];
  maxAttempts?: number;
  approval?: ApprovalMode | 'required';
  hill?: string;
  network?: boolean;
  paths?: readonly string[];
  contextPaths?: readonly string[];
  checks?: readonly string[];
  metric?: string;
  category?: string;
  plan?: string;
}>;

export type MarkdownGoal = Readonly<{
  valid: true;
  file: string;
  id: string;
  title: string;
  body: string;
  priority: number;
  dependsOn: readonly string[];
  maxAttempts?: number;
  approval: ApprovalMode;
  hill?: string;
  network: boolean;
  paths: readonly string[];
  contextPaths: readonly string[];
  checks: readonly string[];
  metric?: string;
  category?: string;
  plan?: string;
  contractHash: string;
}>;

export type InvalidMarkdownGoal = Readonly<{ valid: false; file: string; id: string; error: string }>;
export type MarkdownGoalEntry = MarkdownGoal | InvalidMarkdownGoal;
export type MarkdownGoalSet = Readonly<{
  entries: readonly MarkdownGoalEntry[];
  goals: readonly MarkdownGoal[];
  invalid: readonly InvalidMarkdownGoal[];
}>;

type Scalar = string | number | boolean | null;
export type FrontmatterValue = Scalar | readonly Scalar[];

const knownFields = new Set([
  'id', 'title', 'priority', 'dependsOn', 'maxAttempts', 'approval', 'hill', 'network',
  'paths', 'contextPaths', 'checks', 'metric', 'category', 'plan',
]);
const kebabPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const reservedPlannerPrefixes = ['repair-', 'improve-'];
const maxGoalFileBytes = 256 * 1024;
const maxGoalFiles = 512;
const maxBodyBytes = 64 * 1024;
const maxTitleBytes = 512;
const maxListItems = 64;

function fail(detail: string): never {
  throw new Error(detail);
}

function parseQuoted(raw: string, label: string): { value: string; rest: string } {
  if (raw[0] === '"') {
    const match = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.exec(raw);
    if (!match) fail(`${label}: unterminated or invalid double-quoted string`);
    return { value: JSON.parse(match[0]) as string, rest: raw.slice(match[0].length) };
  }
  let value = '';
  for (let index = 1; index < raw.length; index++) {
    if (raw[index] === "'") {
      if (raw[index + 1] === "'") {
        value += "'";
        index++;
        continue;
      }
      return { value, rest: raw.slice(index + 1) };
    }
    value += raw[index];
  }
  return fail(`${label}: unterminated single-quoted string`);
}

function stripComment(raw: string): string {
  const match = /(^|\s)#/.exec(raw);
  return (match ? raw.slice(0, match.index) : raw).trim();
}

function parseScalar(raw: string, label: string): Scalar {
  const text = raw.trim();
  if (text[0] === '"' || text[0] === "'") {
    const { value, rest } = parseQuoted(text, label);
    if (stripComment(rest) !== '') fail(`${label}: unexpected text after quoted string`);
    return value;
  }
  const plain = stripComment(text);
  if (plain === '' || plain === '~' || plain === 'null') return null;
  if (plain === 'true') return true;
  if (plain === 'false') return false;
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(plain)) return Number(plain);
  if (/^[[\]{}&*!|>%@`]/.test(plain)) fail(`${label}: unsupported YAML syntax; quote the value`);
  return plain;
}

function parseInlineList(raw: string, label: string): Scalar[] {
  const items: Scalar[] = [];
  let rest = raw.trim().slice(1);
  while (true) {
    rest = rest.trimStart();
    if (rest[0] === ']') {
      if (stripComment(rest.slice(1)) !== '') fail(`${label}: unexpected text after list`);
      return items;
    }
    let item: Scalar;
    if (rest[0] === '"' || rest[0] === "'") {
      const parsed = parseQuoted(rest, label);
      item = parsed.value;
      rest = parsed.rest.trimStart();
    } else {
      const end = rest.search(/[,\]]/);
      if (end < 0) fail(`${label}: unterminated list`);
      item = parseScalar(rest.slice(0, end), label);
      rest = rest.slice(end);
    }
    items.push(item);
    if (rest[0] === ',') rest = rest.slice(1);
    else if (rest[0] !== ']') fail(`${label}: expected , or ] in list`);
  }
}

// Parses the small, strict YAML subset goal files use: scalars, quoted strings, inline lists, and block lists.
export function parseFrontmatter(text: string): { fields: Readonly<Record<string, FrontmatterValue>>; body: string; hasFrontmatter: boolean } {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('---\n')) return { fields: Object.freeze({}), body: normalized, hasFrontmatter: false };
  const lines = normalized.split('\n');
  const end = lines.findIndex((line, index) => index > 0 && /^---\s*$/.test(line));
  if (end < 0) fail('frontmatter is missing its closing --- line');
  const fields: Record<string, FrontmatterValue> = Object.create(null);
  let listKey: string | undefined;
  for (let index = 1; index < end; index++) {
    const line = lines[index];
    const label = `frontmatter line ${index + 1}`;
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    if (/^\t/.test(line)) fail(`${label}: tabs are not allowed for indentation`);
    const item = /^\s+-\s+(.*)$/.exec(line) ?? /^\s+-$/.exec(line);
    if (item) {
      if (listKey === undefined) fail(`${label}: list item without a list key`);
      const current = fields[listKey] as Scalar[];
      current.push(parseScalar(item[1] ?? '', label));
      continue;
    }
    const pair = /^([A-Za-z][A-Za-z0-9_]*):(?:\s+(.*))?$/.exec(line);
    if (!pair) fail(`${label}: expected "key: value"`);
    const [, key, rawValue = ''] = pair;
    if (Object.hasOwn(fields, key)) fail(`${label}: duplicate key ${key}`);
    listKey = undefined;
    const value = rawValue.trim();
    if (value === '' || value.startsWith('#')) {
      fields[key] = [];
      listKey = key;
    } else if (value.startsWith('[')) {
      fields[key] = parseInlineList(value, label);
    } else {
      fields[key] = parseScalar(value, label);
    }
  }
  for (const [key, value] of Object.entries(fields)) if (Array.isArray(value)) Object.freeze(value);
  return { fields: Object.freeze(fields), body: lines.slice(end + 1).join('\n'), hasFrontmatter: true };
}

export function kebabCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function boundedText(value: unknown, field: string, limit: number): string {
  if (typeof value !== 'string' || value.trim() === '') fail(`${field} must be non-empty text`);
  if (Buffer.byteLength(value, 'utf8') > limit) fail(`${field} exceeds ${limit} bytes`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) fail(`${field} contains control characters`);
  return value;
}

function optionalText(value: unknown, field: string, limit = 1024): string | undefined {
  if (value === undefined || value === null) return undefined;
  return boundedText(typeof value === 'number' ? String(value) : value, field, limit);
}

function textList(value: unknown, field: string): readonly string[] {
  if (value === undefined || value === null) return Object.freeze([]);
  const items = Array.isArray(value) ? value : [value];
  if (items.length > maxListItems) fail(`${field} has more than ${maxListItems} items`);
  return Object.freeze(items.map((item, index) => boundedText(typeof item === 'number' ? String(item) : item, `${field}[${index}]`, 4096)));
}

function pathList(value: unknown, field: string): readonly string[] {
  const items = textList(value, field);
  const seen = new Set<string>();
  for (const path of items) {
    const problem = repoPathProblem(path) ?? (path.endsWith('/') ? 'path must name a file, not a directory' : undefined);
    if (problem) fail(`${field} entry ${JSON.stringify(path)}: ${problem}`);
    const folded = path.toLowerCase();
    if (seen.has(folded)) fail(`${field} repeats ${JSON.stringify(path)}`);
    seen.add(folded);
  }
  return items;
}

function idList(value: unknown, field: string): readonly string[] {
  const items = textList(value, field);
  for (const id of items) if (!isGoalId(id)) fail(`${field} entry ${JSON.stringify(id)} is not a valid goal id`);
  return items;
}

function normalizeBody(body: string): string {
  return body.replace(/\r\n?/g, '\n').split('\n').map(line => line.replace(/[ \t]+$/, '')).join('\n').trim();
}

function firstHeading(body: string): string | undefined {
  const match = /^#[ \t]+(.+?)[ \t#]*$/m.exec(body);
  return match ? match[1].trim() : undefined;
}

// Hashes only the semantic contract. Scheduling metadata (priority, dependsOn, maxAttempts, hill, category, plan)
// is excluded so reprioritizing or reordering goals never invalidates running or landed work.
export function markdownContractHash(goal: Pick<MarkdownGoalInput, 'id' | 'title' | 'body' | 'approval' | 'paths' | 'checks' | 'metric'>): string {
  const canonical = {
    approval: goal.approval === 'required' ? 'human' : goal.approval ?? 'auto',
    body: normalizeBody(goal.body),
    checks: [...(goal.checks ?? [])].map(check => check.trim()),
    id: goal.id,
    metric: goal.metric?.trim() ?? null,
    paths: [...new Set(goal.paths ?? [])].sort(),
    title: goal.title.trim(),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function normalizeMarkdownGoal(input: MarkdownGoalInput, file: string): MarkdownGoal {
  if (!isGoalId(input.id)) fail(`id ${JSON.stringify(input.id)} is not a valid goal id`);
  const title = boundedText(input.title, 'title', maxTitleBytes).trim();
  const body = normalizeBody(boundedText(input.body, 'body', maxBodyBytes));
  const priority = input.priority ?? 0;
  if (typeof priority !== 'number' || !Number.isFinite(priority)) fail('priority must be a finite number');
  const maxAttempts = input.maxAttempts;
  if (maxAttempts !== undefined && (typeof maxAttempts !== 'number' || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100)) {
    fail('maxAttempts must be an integer from 1 to 100');
  }
  const approval = input.approval === 'required' ? 'human' : input.approval ?? 'auto';
  if (approval !== 'auto' && approval !== 'human') fail('approval must be "auto" or "human"');
  const network = input.network ?? false;
  if (typeof network !== 'boolean') fail('network must be true or false');
  const dependsOn = idList(input.dependsOn, 'dependsOn');
  if (dependsOn.includes(input.id)) fail('dependsOn must not include the goal itself');
  const checks = textList(input.checks, 'checks');
  for (const check of checks) parseCheckCommand(check);
  const goal = {
    valid: true as const,
    file,
    id: input.id,
    title,
    body,
    priority,
    dependsOn,
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    approval,
    ...optionalField('hill', optionalText(input.hill, 'hill', 256)),
    network,
    paths: pathList(input.paths, 'paths'),
    contextPaths: pathList(input.contextPaths, 'contextPaths'),
    checks,
    ...optionalField('metric', optionalText(input.metric, 'metric')),
    ...optionalField('category', optionalText(input.category, 'category', 128)),
    ...optionalField('plan', optionalText(input.plan, 'plan', 16 * 1024)),
  };
  return Object.freeze({ ...goal, contractHash: markdownContractHash(goal) });
}

function optionalField<K extends string>(key: K, value: string | undefined): { [P in K]?: string } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: string };
}

export function parseMarkdownGoal(text: string, file: string): MarkdownGoal {
  const { fields, body } = parseFrontmatter(text);
  for (const key of Object.keys(fields)) if (!knownFields.has(key)) fail(`unknown frontmatter field ${key}`);
  const stem = basename(file).replace(/\.md$/i, '');
  const id = fields.id ?? kebabCase(stem);
  if (typeof id !== 'string') fail('id must be text');
  const title = fields.title ?? firstHeading(body);
  if (title === undefined || title === null) fail('goal needs a title field or a "# " heading');
  const value = (key: string): never => (fields[key] === null ? undefined : fields[key]) as never;
  return normalizeMarkdownGoal({
    id,
    title: typeof title === 'number' ? String(title) : title as string,
    body,
    priority: value('priority'),
    dependsOn: value('dependsOn'),
    maxAttempts: value('maxAttempts'),
    approval: value('approval'),
    hill: value('hill'),
    network: value('network'),
    paths: value('paths'),
    contextPaths: value('contextPaths'),
    checks: value('checks'),
    metric: value('metric'),
    category: value('category'),
    plan: value('plan'),
  }, file);
}

// Loads every top-level `*.md` file except README.md. Bad files become invalid entries instead of stopping the load.
export function loadMarkdownGoals(directory: string): MarkdownGoalSet {
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (!info) return Object.freeze({ entries: Object.freeze([]), goals: Object.freeze([]), invalid: Object.freeze([]) });
  if (!info.isDirectory()) throw new Error(`Goals path is not a directory: ${directory}`);
  const names = readdirSync(directory).filter(name => name.toLowerCase().endsWith('.md') && name.toLowerCase() !== 'readme.md').sort();
  if (names.length > maxGoalFiles) throw new Error(`Goals directory has more than ${maxGoalFiles} Markdown files`);
  const parsed: MarkdownGoalEntry[] = [];
  for (const name of names) {
    const path = join(directory, name);
    const fallbackId = kebabCase(name.replace(/\.md$/i, '')) || name;
    try {
      const entry = lstatSync(path);
      if (!entry.isFile()) fail('goal file must be a regular file, not a symlink or directory');
      if (entry.size > maxGoalFileBytes) fail(`goal file exceeds ${maxGoalFileBytes} bytes`);
      const raw = readFileSync(path);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
      if (text.includes('\0')) fail('goal file contains NUL bytes');
      parsed.push(parseMarkdownGoal(text, name));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      parsed.push(Object.freeze({ valid: false as const, file: name, id: fallbackId, error: message }));
    }
  }
  // An id claimed by more than one file is ambiguous, so every claimant becomes invalid until a person resolves it.
  const owners = new Map<string, string[]>();
  for (const entry of parsed) {
    if (entry.valid) owners.set(entry.id.toLowerCase(), [...owners.get(entry.id.toLowerCase()) ?? [], entry.file]);
  }
  const entries = parsed.map((entry): MarkdownGoalEntry => {
    const files = entry.valid ? owners.get(entry.id.toLowerCase())! : [];
    if (files.length < 2) return entry;
    return Object.freeze({ valid: false as const, file: entry.file, id: entry.id, error: `duplicate goal id ${entry.id} in ${files.join(', ')}` });
  });
  return Object.freeze({
    entries: Object.freeze(entries),
    goals: Object.freeze(entries.filter((entry): entry is MarkdownGoal => entry.valid)),
    invalid: Object.freeze(entries.filter((entry): entry is InvalidMarkdownGoal => !entry.valid)),
  });
}

function yamlString(value: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9 ._/:()+,-]*$/.test(value) && !/(^|\s)#/.test(value) &&
    !['true', 'false', 'null', '~'].includes(value) && !/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value) &&
    !/[:,]\s|[:,]$/.test(value) ? value : JSON.stringify(value);
}

export function serializeMarkdownGoal(input: MarkdownGoalInput): string {
  const goal = normalizeMarkdownGoal(input, `${input.id}.md`);
  const lines = ['---', `id: ${yamlString(goal.id)}`, `title: ${yamlString(goal.title)}`];
  if (goal.priority !== 0) lines.push(`priority: ${goal.priority}`);
  if (goal.approval !== 'auto') lines.push(`approval: ${goal.approval}`);
  if (goal.maxAttempts !== undefined) lines.push(`maxAttempts: ${goal.maxAttempts}`);
  if (goal.network) lines.push('network: true');
  for (const key of ['hill', 'metric', 'category', 'plan'] as const) {
    const value = goal[key];
    if (value !== undefined) lines.push(`${key}: ${yamlString(value)}`);
  }
  for (const key of ['dependsOn', 'paths', 'contextPaths', 'checks'] as const) {
    const values = goal[key];
    if (values.length === 0) continue;
    lines.push(`${key}:`);
    for (const value of values) lines.push(`  - ${yamlString(value)}`);
  }
  lines.push('---', '', goal.body, '');
  return lines.join('\n');
}

export type WriteMarkdownGoalOptions = Readonly<{ overwrite?: boolean }>;

// Writes `<id>.md` into the goals directory. The id must be strict kebab-case, so it can never name another path.
export function writeMarkdownGoal(directory: string, input: MarkdownGoalInput, options: WriteMarkdownGoalOptions = {}): string {
  if (typeof input.id !== 'string' || !kebabPattern.test(input.id) || input.id.length > 128) {
    throw new Error(`Goal id ${JSON.stringify(input.id)} must be kebab-case (a-z, 0-9, single hyphens)`);
  }
  if (directory.split(/[\\/]/).includes('..')) throw new Error('Goals directory must not contain .. segments');
  const text = serializeMarkdownGoal(input);
  ensurePrivateDirectory(directory);
  const path = join(directory, `${input.id}.md`);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | (options.overwrite ? constants.O_TRUNC : constants.O_EXCL);
  let fd: number;
  try {
    fd = openSync(path, flags, 0o644);
  } catch (error) {
    if (hasCode(error, 'EEXIST')) throw new Error(`Goal file already exists: ${input.id}.md`, { cause: error });
    throw error;
  }
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  return path;
}

export type ProposalProblem = Readonly<{ id: string; reason: string }>;
export type ProposalValidation = Readonly<{ ok: boolean; accepted: readonly MarkdownGoal[]; problems: readonly ProposalProblem[] }>;

// Checks proposed goals against existing ones: valid kebab ids, no overwrites, known dependencies, and an acyclic graph.
export function validateProposedMarkdownGoals(existing: readonly Pick<MarkdownGoal, 'id' | 'dependsOn'>[],
  proposed: readonly MarkdownGoalInput[], options: Readonly<{ plannerAuthored?: boolean }> = {}): ProposalValidation {
  const problems: ProposalProblem[] = [];
  const accepted: MarkdownGoal[] = [];
  const existingIds = new Set(existing.map(goal => goal.id.toLowerCase()));
  const proposedIds = new Set<string>();
  for (const input of proposed) {
    const id = typeof input.id === 'string' ? input.id : String(input.id);
    const folded = id.toLowerCase();
    let reason: string | undefined;
    if (!kebabPattern.test(id) || id.length > 128) reason = 'id must be kebab-case';
    else if (existingIds.has(folded)) reason = 'a goal with this id already exists';
    else if (proposedIds.has(folded)) reason = 'duplicate proposed id';
    else if (options.plannerAuthored && reservedPlannerPrefixes.some(prefix => id.startsWith(prefix))) reason = 'repair- and improve- ids are reserved for the engine';
    if (reason === undefined) {
      try {
        accepted.push(normalizeMarkdownGoal(input, `${id}.md`));
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
    }
    proposedIds.add(folded);
    if (reason !== undefined) problems.push({ id, reason });
  }
  const graph = new Map<string, readonly string[]>();
  for (const goal of existing) graph.set(goal.id, goal.dependsOn);
  for (const goal of accepted) graph.set(goal.id, goal.dependsOn);
  for (const goal of accepted) {
    const missing = goal.dependsOn.filter(dependency => !graph.has(dependency));
    if (missing.length) problems.push({ id: goal.id, reason: `unknown dependencies: ${missing.join(', ')}` });
  }
  const cycle = findCycle(graph);
  if (cycle) problems.push({ id: cycle[0], reason: `dependency cycle: ${cycle.join(' -> ')}` });
  const rejected = new Set(problems.map(problem => problem.id));
  return Object.freeze({
    ok: problems.length === 0,
    accepted: Object.freeze(problems.length ? accepted.filter(goal => !rejected.has(goal.id)) : accepted),
    problems: Object.freeze(problems),
  });
}

export function findCycle(graph: ReadonlyMap<string, readonly string[]>): string[] | undefined {
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  function visit(id: string): string[] | undefined {
    const mark = state.get(id);
    if (mark === 'done') return undefined;
    if (mark === 'visiting') return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, 'visiting');
    stack.push(id);
    for (const dependency of graph.get(id) ?? []) {
      if (!graph.has(dependency)) continue;
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(id, 'done');
    return undefined;
  }
  for (const id of [...graph.keys()].sort()) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return undefined;
}

export type CheckCommand = Readonly<{ args: readonly string[]; expectedOutput: string }>;

// A check is a command line split like a shell would split words, without expansion. Text after an unquoted `=>`
// is the exact stdout the command must print; without it the command must print nothing.
export function parseCheckCommand(text: string): CheckCommand {
  const args: string[] = [];
  let index = 0;
  let expectedOutput = '';
  while (index < text.length) {
    while (index < text.length && /[ \t]/.test(text[index])) index++;
    if (index >= text.length) break;
    if (text.startsWith('=>', index) && (index + 2 === text.length || /[ \t]/.test(text[index + 2]))) {
      expectedOutput = text.slice(index + 2).replace(/^[ \t]/, '');
      break;
    }
    let word = '';
    while (index < text.length && !/[ \t]/.test(text[index])) {
      const char = text[index];
      if (char === "'") {
        const end = text.indexOf("'", index + 1);
        if (end < 0) fail(`check ${JSON.stringify(text)} has an unterminated quote`);
        word += text.slice(index + 1, end);
        index = end + 1;
      } else if (char === '"') {
        index++;
        while (index < text.length && text[index] !== '"') {
          if (text[index] === '\\' && index + 1 < text.length && /["\\]/.test(text[index + 1])) index++;
          word += text[index++];
        }
        if (index >= text.length) fail(`check ${JSON.stringify(text)} has an unterminated quote`);
        index++;
      } else if (char === '\\' && index + 1 < text.length) {
        word += text[index + 1];
        index += 2;
      } else {
        word += char;
        index++;
      }
    }
    args.push(word);
  }
  if (args.length === 0) fail(`check ${JSON.stringify(text)} has no command`);
  return Object.freeze({ args: Object.freeze(args), expectedOutput });
}

export function formatCheckCommand(check: CheckCommand): string {
  const words = check.args.map(arg => /^[A-Za-z0-9@%+=:,./_-]+$/.test(arg) && arg !== '=>' ? arg : `'${arg.replace(/'/g, `'\\''`)}'`);
  return check.expectedOutput === '' ? words.join(' ') : `${words.join(' ')} => ${check.expectedOutput}`;
}

export type ContractOptions = Readonly<{ ambitionId?: string }>;

function requireContractPaths(goal: MarkdownGoal): void {
  if (goal.paths.length === 0) throw new Error(`Goal ${goal.id} needs at least one path before it can run`);
  if (goal.checks.length === 0) throw new Error(`Goal ${goal.id} needs at least one check before it can run`);
}

export function toTargetGoal(goal: MarkdownGoal, options: ContractOptions = {}): TargetGoal {
  requireContractPaths(goal);
  const ambitionId = options.ambitionId ?? (goal.hill === undefined ? 'maxxing' : kebabCase(goal.hill));
  if (!isGoalId(ambitionId)) throw new Error(`Goal ${goal.id} has no valid ambition id`);
  return Object.freeze({
    id: goal.id,
    ambitionId,
    title: goal.title,
    body: goal.body,
    editableFiles: Object.freeze([...goal.paths]),
    contextFiles: Object.freeze([...goal.contextPaths]),
    checks: Object.freeze(goal.checks.map(parseCheckCommand)),
  });
}

export function toGoalContract(goal: MarkdownGoal, options: ContractOptions & Readonly<{ language: SourceLanguage }>): Goal {
  const target = toTargetGoal(goal, options);
  return Object.freeze({
    id: target.id, ambitionId: target.ambitionId, title: target.title, body: target.body, language: options.language,
    editableFiles: target.editableFiles, contextFiles: target.contextFiles, checks: target.checks,
  });
}

export function fromGoalContract(goal: Goal | TargetGoal, extras: Partial<Omit<MarkdownGoalInput, 'id' | 'title' | 'body' | 'paths' | 'contextPaths' | 'checks'>> = {}): MarkdownGoalInput {
  return Object.freeze({
    ...extras,
    id: goal.id,
    title: goal.title,
    body: goal.body,
    hill: extras.hill ?? goal.ambitionId,
    paths: Object.freeze([...goal.editableFiles]),
    contextPaths: Object.freeze([...goal.contextFiles]),
    checks: Object.freeze(goal.checks.map(formatCheckCommand)),
  });
}
