import { parseJson } from './native_contracts.ts';

export type TargetSettings = Readonly<{
  branch: string;
  editable: readonly string[];
  protected: readonly string[];
  checks: readonly (readonly string[])[];
  health: readonly (readonly string[])[];
  landing: 'local' | 'pr';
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

export function parseTargetSettings(raw: Buffer): TargetSettings {
  let input: unknown;
  try {
    input = parseJson(decoder.decode(raw));
  } catch {
    invalid();
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input) ||
      Object.keys(input).length !== members.length ||
      !members.every(member => Object.hasOwn(input, member))) invalid();
  const { branch, editable, protected: protectedPaths, checks, health, landing } = input as Record<string, unknown>;
  if (typeof branch !== 'string' || !validBranch(branch) || (landing !== 'local' && landing !== 'pr')) invalid();
  return Object.freeze({
    branch,
    editable: patterns(editable, 1),
    protected: patterns(protectedPaths, 0),
    checks: commands(checks),
    health: commands(health),
    landing,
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
