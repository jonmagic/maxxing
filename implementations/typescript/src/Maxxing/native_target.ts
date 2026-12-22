import { posix } from 'node:path';
import { parseJson } from './native_contracts.ts';

export type TargetDependency = { path: string; from: string };

export type TargetHandoff = Readonly<{ goal: string; contractHash: string; checks: readonly (readonly string[])[] }>;

export type TargetSettings = Readonly<{
  handoffs?: readonly TargetHandoff[];
  branch: string;
  editable: readonly string[];
  protected: readonly string[];
  checks: readonly (readonly string[])[];
  health: readonly (readonly string[])[];
  landing: 'local' | 'pr';
  builderMode?: 'patch' | 'workspace';
  dependencies?: readonly TargetDependency[];
}>;

const members = ['branch', 'editable', 'protected', 'checks', 'health', 'landing'];
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function invalid(): never {
  throw new Error('invalid target settings');
}

function validBranch(value: string): boolean {
  return value !== '' && value !== 'HEAD' && !value.startsWith('-') &&
    !value.endsWith('.') && !value.includes('..') && !value.includes('@{') &&
    !/[\x00-\x20\x7f~^:?*\[\\]/.test(value) &&
    value.split('/').every(part => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

function pathSegments(path: string): string[] | null {
  if (/[\\\0]/.test(path)) return null;
  const parts = path.split('/');
  return parts.every(part => part !== '' && part !== '.' && part !== '..') ? parts : null;
}

function bounded(value: unknown, min: number, max: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) invalid();
  return value;
}

function patterns(value: unknown, min: number): readonly string[] {
  return Object.freeze(bounded(value, min, 64).map(pattern => {
    if (typeof pattern !== 'string') invalid();
    const parts = pathSegments(pattern);
    if (!parts || parts.some(part => part !== '**' && part.includes('**'))) invalid();
    return pattern;
  }));
}

function validExecutable(value: string): boolean {
  const leaf = value.slice(value.lastIndexOf('/') + 1);
  return leaf !== '' && leaf !== '.' && leaf !== '..' && !/[\\\0]/.test(value) &&
    (leaf === value || value.startsWith('./'));
}

function commands(value: unknown): readonly (readonly string[])[] {
  return Object.freeze(bounded(value, 1, 16).map(command => {
    const argv = bounded(command, 1, 32).map(arg => {
      if (typeof arg !== 'string' || arg.trim() === '') invalid();
      return arg;
    });
    if (!validExecutable(argv[0])) invalid();
    return Object.freeze(argv);
  }));
}

function parseHandoffs(value: unknown): readonly TargetHandoff[] {
  const seen = new Set<string>();
  return Object.freeze(bounded(value, 0, 16).map(entry => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry) ||
        Object.keys(entry).length !== 3 || !['goal', 'contractHash', 'checks'].every(key => Object.hasOwn(entry, key))) invalid();
    const { goal, contractHash, checks } = entry as Record<string, unknown>;
    if (typeof goal !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(goal) || goal.includes('..') || seen.has(goal) ||
        typeof contractHash !== 'string' || !/^[0-9a-f]{64}$/.test(contractHash)) invalid();
    seen.add(goal);
    return Object.freeze({ goal, contractHash, checks: commands(checks) });
  }));
}

function parseDependencies(value: unknown, editable: readonly string[]): readonly TargetDependency[] {
  return Object.freeze(bounded(value, 0, 8).map(entry => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry) ||
        Object.keys(entry).length !== 2 || !Object.hasOwn(entry, 'path') || !Object.hasOwn(entry, 'from')) invalid();
    const { path, from } = entry as Record<string, unknown>;
    if (typeof path !== 'string' || typeof from !== 'string') invalid();
    const parts = pathSegments(path);
    if (!parts || path.includes('*') || editable.some(pattern => matches(pattern, parts))) invalid();
    if (!posix.isAbsolute(from) || from.includes('\0') ||
        from.split('/').some(part => part === '.' || part === '..')) invalid();
    return Object.freeze({ path, from });
  }));
}

export function parseTargetSettings(raw: Buffer): TargetSettings {
  let input: unknown;
  try {
    input = parseJson(decoder.decode(raw));
  } catch {
    invalid();
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) invalid();
  const hasDependencies = Object.hasOwn(input, 'dependencies');
  const hasBuilderMode = Object.hasOwn(input, 'builderMode');
  const hasHandoffs = Object.hasOwn(input, 'handoffs');
  if (Object.keys(input).length !== members.length + Number(hasDependencies) + Number(hasBuilderMode) + Number(hasHandoffs) ||
      !members.every(member => Object.hasOwn(input, member))) invalid();
  const { branch, editable, protected: protectedPaths, checks, health, landing, dependencies, builderMode, handoffs } = input as Record<string, unknown>;
  if (typeof branch !== 'string' || !validBranch(branch) || (landing !== 'local' && landing !== 'pr')) invalid();
  if (hasBuilderMode && builderMode !== 'patch' && builderMode !== 'workspace') invalid();
  const editablePatterns = patterns(editable, 1);
  return Object.freeze({
    branch,
    editable: editablePatterns,
    protected: patterns(protectedPaths, 0),
    checks: commands(checks),
    health: commands(health),
    landing,
    ...(builderMode ? { builderMode } : {}),
    ...(hasDependencies ? { dependencies: parseDependencies(dependencies, editablePatterns) } : {}),
    ...(hasHandoffs ? { handoffs: parseHandoffs(handoffs) } : {}),
  });
}

function segmentMatches(pattern: string, value: string): boolean {
  let p = 0;
  let v = 0;
  let star = -1;
  let retry = 0;
  while (v < value.length) {
    if (pattern[p] === '*') {
      star = p++;
      retry = v;
    } else if (pattern[p] === value[v]) {
      p++;
      v++;
    } else if (star !== -1) {
      p = star + 1;
      v = ++retry;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

function matches(pattern: string, path: readonly string[]): boolean {
  // Each entry records whether the pattern so far matches that many path segments.
  const reachable = new Uint8Array(path.length + 1);
  reachable[0] = 1;
  for (const part of pattern.split('/')) {
    if (part === '**') {
      for (let i = 1; i < reachable.length; i++) reachable[i] |= reachable[i - 1];
    } else {
      for (let i = path.length; i > 0; i--) {
        reachable[i] = reachable[i - 1] && segmentMatches(part, path[i - 1]) ? 1 : 0;
      }
      reachable[0] = 0;
    }
  }
  return reachable[path.length] === 1;
}

export function pathAllowed(settings: TargetSettings, path: string): boolean {
  const parts = pathSegments(path);
  return parts !== null && settings.editable.some(pattern => matches(pattern, parts)) &&
    !settings.protected.some(pattern => matches(pattern, parts));
}
