import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { parseRouteOverrides, type RouteOverrides } from './native_contracts.ts';
import { assertRepoPath, isRecord, readTextFile, sanitizeText } from './native_operator_state.ts';

// Steering lives in the target repository: `maxxing.json` for policy and short Markdown docs that tell workers and
// the planner what the project wants (ambition), the current pushes (hills), and the rules (constraints).
export type LandingMode = 'land' | 'pr' | 'human' | 'off';
export type PathRule = Readonly<{ path: string; landing: LandingMode }>;
export type SteeringConfig = Readonly<{
  version: 1;
  goalsDir: string;
  ambition: string;
  hills: string;
  constraints: string;
  checks: readonly string[];
  landing: LandingMode;
  pathRules: readonly PathRule[];
  protectedPaths: readonly string[];
  selfAutonomy?: Readonly<{ landing: LandingMode }>;
  routes?: RouteOverrides;
}>;
export type SteeringDoc = Readonly<{ path: string; text: string; truncated: boolean }>;
export type Steering = Readonly<{
  root: string;
  configFound: boolean;
  config: SteeringConfig;
  ambition?: SteeringDoc;
  hills?: SteeringDoc;
  constraints?: SteeringDoc;
  protectedPaths: readonly string[];
  steeringHash: string;
}>;

export const configFileName = 'maxxing.json';
const modernConfig = '.maxxing/config.json';
const modernDefaults = { goalsDir: '.maxxing/goals', ambition: '.maxxing/ambition.md', hills: '.maxxing/hills.md', constraints: '.maxxing/constraints.md' };
export const defaultProtectedPaths: readonly string[] = Object.freeze([
  'maxxing.json', 'maxxing/ambition.md', 'maxxing/hills.md', 'maxxing/constraints.md', 'AGENTS.md', 'AMBITION.md',
  '.maxxing/config.json', '.maxxing/ambition.md', '.maxxing/hills.md', '.maxxing/constraints.md',
]);
export const landingModes: readonly LandingMode[] = Object.freeze(['land', 'pr', 'human', 'off']);
const defaults = Object.freeze({
  goalsDir: 'maxxing/goals', ambition: 'maxxing/ambition.md', hills: 'maxxing/hills.md', constraints: 'maxxing/constraints.md',
});
const configKeys = new Set(['$schema', 'version', 'goalsDir', 'ambition', 'hills', 'constraints', 'checks', 'landing', 'pathRules', 'protectedPaths', 'selfAutonomy', 'routes']);
const maxDocBytes = 32 * 1024;
const maxConfigBytes = 64 * 1024;

function invalidConfig(detail: string): never {
  throw new Error(`Invalid ${configFileName}: ${detail}`);
}

function landingMode(value: unknown, label: string): LandingMode {
  if (value === 'approve') return 'human';
  if (typeof value !== 'string' || !landingModes.includes(value as LandingMode)) invalidConfig(`${label} must be one of ${landingModes.join(', ')}`);
  return value as LandingMode;
}

function configPath(value: unknown, label: string, fallback: string, directory = false): string {
  if (value === undefined) return fallback;
  const path = assertRepoPath(value, `${configFileName} ${label}`);
  if (!directory && path.endsWith('/')) invalidConfig(`${label} must name a file`);
  return directory ? path.replace(/\/$/, '') : path;
}

export function parseSteeringConfig(input: unknown): SteeringConfig {
  if (input === undefined) {
    return Object.freeze({ version: 1, ...defaults, checks: Object.freeze([]), landing: 'land', pathRules: Object.freeze([]), protectedPaths: Object.freeze([]) });
  }
  if (!isRecord(input)) invalidConfig('expected a JSON object');
  for (const key of Object.keys(input)) if (!configKeys.has(key)) invalidConfig(`unknown field ${key}`);
  if (input.version !== undefined && input.version !== 1) invalidConfig('version must be 1');
  const list = (value: unknown, label: string): readonly unknown[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 128) invalidConfig(`${label} must be a list of at most 128 entries`);
    return value;
  };
  const checks = list(input.checks, 'checks').map((check, index) => {
    if (typeof check !== 'string' || !check.trim() || Buffer.byteLength(check) > 4096) invalidConfig(`checks[${index}] must be a command string`);
    return check;
  });
  const pathRules = list(input.pathRules, 'pathRules').map((rule, index) => {
    if (!isRecord(rule) || Object.keys(rule).some(key => key !== 'path' && key !== 'landing')) invalidConfig(`pathRules[${index}] must be { path, landing }`);
    return Object.freeze({ path: assertRepoPath(rule.path, `${configFileName} pathRules[${index}].path`), landing: landingMode(rule.landing, `pathRules[${index}].landing`) });
  });
  const protectedPaths = list(input.protectedPaths, 'protectedPaths').map((path, index) => assertRepoPath(path, `${configFileName} protectedPaths[${index}]`));
  let selfAutonomy: { landing: LandingMode } | undefined;
  if (input.selfAutonomy !== undefined) {
    if (!isRecord(input.selfAutonomy) || Object.keys(input.selfAutonomy).some(key => key !== 'landing')) invalidConfig('selfAutonomy must be { landing }');
    selfAutonomy = Object.freeze({ landing: landingMode(input.selfAutonomy.landing, 'selfAutonomy.landing') });
  }
  const routes = input.routes === undefined ? undefined : parseRouteOverrides(input.routes);
  return Object.freeze({
    version: 1,
    goalsDir: configPath(input.goalsDir, 'goalsDir', defaults.goalsDir, true),
    ambition: configPath(input.ambition, 'ambition', defaults.ambition),
    hills: configPath(input.hills, 'hills', defaults.hills),
    constraints: configPath(input.constraints, 'constraints', defaults.constraints),
    checks: Object.freeze(checks),
    landing: input.landing === undefined ? 'land' : landingMode(input.landing, 'landing'),
    pathRules: Object.freeze(pathRules),
    protectedPaths: Object.freeze(protectedPaths),
    ...(selfAutonomy ? { selfAutonomy } : {}),
    ...(routes ? { routes } : {}),
  });
}

function within(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === '' || (suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

export class UnsafeSteeringPath extends Error {}

// Resolves a validated repository path and rejects anything whose real location escapes the repository root,
// including a symlink in any parent directory.
export function resolveRepoPath(root: string, path: string): string | undefined {
  assertRepoPath(path);
  const realRoot = realpathSync.native(root);
  const absolute = join(realRoot, path);
  if (!lstatSync(absolute, { throwIfNoEntry: false })) {
    let parent = absolute;
    while (parent !== realRoot && !lstatSync(parent, { throwIfNoEntry: false })) parent = join(parent, '..');
    if (!within(realRoot, realpathSync.native(parent))) throw new UnsafeSteeringPath(`Path escapes the repository: ${path}`);
    return undefined;
  }
  if (!within(realRoot, realpathSync.native(absolute))) throw new UnsafeSteeringPath(`Path escapes the repository: ${path}`);
  return absolute;
}

function readDoc(root: string, path: string): SteeringDoc | undefined {
  const absolute = resolveRepoPath(root, path);
  if (absolute === undefined) return undefined;
  const info = lstatSync(absolute);
  if (!info.isFile()) throw new UnsafeSteeringPath(`Steering doc is not a regular file: ${path}`);
  const raw = readTextFile(absolute, 4 * 1024 * 1024) ?? '';
  const text = sanitizeText(raw, maxDocBytes).trim();
  return Object.freeze({ path, text, truncated: Buffer.byteLength(raw.trim(), 'utf8') > maxDocBytes });
}

export function computeSteeringHash(parts: Readonly<{ ambition?: string; hills?: string; constraints?: string }>): string {
  return createHash('sha256').update(JSON.stringify({
    ambition: parts.ambition ?? null, hills: parts.hills ?? null, constraints: parts.constraints ?? null,
  })).digest('hex');
}

export function loadSteering(root: string): Steering {
  const modern = [modernConfig, ...Object.values(modernDefaults)].some(path => resolveRepoPath(root, path) !== undefined);
  const configPath = modern ? modernConfig : configFileName;
  const configAbsolute = resolveRepoPath(root, configPath);
  let raw: unknown;
  if (configAbsolute !== undefined) {
    const text = readTextFile(configAbsolute, maxConfigBytes);
    try {
      raw = JSON.parse(text ?? '');
    } catch (error) {
      throw new Error(`Invalid ${configPath}: malformed JSON`, { cause: error });
    }
  }
  if (raw !== undefined && !isRecord(raw)) invalidConfig('expected a JSON object');
  const config = parseSteeringConfig(modern ? { ...modernDefaults, ...raw } : raw);
  const ambition = readDoc(root, config.ambition);
  const hills = readDoc(root, config.hills);
  const constraints = readDoc(root, config.constraints);
  const protectedPaths = Object.freeze([...new Set([...defaultProtectedPaths, config.ambition, config.hills, config.constraints, ...config.protectedPaths])]);
  return Object.freeze({
    root,
    configFound: configAbsolute !== undefined,
    config,
    ...(ambition ? { ambition } : {}),
    ...(hills ? { hills } : {}),
    ...(constraints ? { constraints } : {}),
    protectedPaths,
    steeringHash: computeSteeringHash({ ambition: ambition?.text, hills: hills?.text, constraints: constraints?.text }),
  });
}

// Rules are exact file paths, or directory prefixes when they end in `/`. Matching folds case because the default
// macOS filesystem does.
export function pathMatchesRule(path: string, rule: string): boolean {
  const target = path.toLowerCase();
  const prefix = rule.toLowerCase();
  return prefix.endsWith('/') ? target.startsWith(prefix) : target === prefix;
}

export function isProtectedPath(path: string, protectedPaths: readonly string[] = defaultProtectedPaths): boolean {
  return protectedPaths.some(rule => pathMatchesRule(path, rule));
}

export function protectedPathsTouched(paths: readonly string[], protectedPaths: readonly string[] = defaultProtectedPaths): string[] {
  return paths.filter(path => isProtectedPath(path, protectedPaths));
}

function clip(text: string, limit: number): string {
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  const marker = '\n[truncated]';
  return `${sanitizeText(text, limit - marker.length)}${marker}`;
}

// Returns the section of hills.md under a heading that names the hill, or undefined when none matches.
export function hillSection(hills: string | undefined, hill: string): string | undefined {
  if (!hills) return undefined;
  const lines = hills.split('\n');
  const wanted = hill.trim().toLowerCase();
  const start = lines.findIndex(line => {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    return match !== null && match[2].trim().toLowerCase() === wanted;
  });
  if (start < 0) return undefined;
  const level = /^(#+)/.exec(lines[start])![1].length;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    const match = /^(#+)\s/.exec(lines[index]);
    if (match && match[1].length <= level) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join('\n').trim();
}

export function buildWorkerSteeringBlock(steering: Steering, options: Readonly<{ hill?: string; maxBytes?: number }> = {}): string {
  const limit = options.maxBytes ?? 8 * 1024;
  const render = (constraints: string | undefined): string => {
    const sections: string[] = [];
    if (steering.ambition?.text) sections.push(`## Ambition\n\n${clip(steering.ambition.text, Math.floor(limit * 0.2))}`);
    if (constraints !== undefined) sections.push(`## Constraints\n\n${constraints}`);
    if (options.hill) {
      const section = hillSection(steering.hills?.text, options.hill);
      sections.push(section ? `## Active hill\n\n${clip(section, Math.floor(limit * 0.3))}` : `## Active hill\n\n${clip(options.hill, 256)}`);
    } else if (steering.hills?.text) sections.push(`## Hills\n\n${clip(steering.hills.text, Math.floor(limit * 0.3))}`);
    sections.push(`## Protected paths\n\nDo not edit outside your authorized paths. Changes to these paths require operator approval: ${steering.protectedPaths.join(', ')}`);
    return `# Repository steering\n\n${sections.join('\n\n')}`;
  };
  const constraintsText = steering.constraints?.text || undefined;
  if (constraintsText !== undefined) {
    const full = render(constraintsText);
    if (Buffer.byteLength(full, 'utf8') <= limit) return full;
  }
  return clip(render(constraintsText === undefined ? undefined : clip(constraintsText, Math.floor(limit * 0.4))), limit);
}

export type PlannerSteeringInput = Readonly<{
  recentLandings?: readonly string[];
  friction?: readonly Readonly<{ id: string; reason: string }>[];
  maxBytes?: number;
}>;

// The planner block carries a steeringHash computed only from ambition, hills, and constraints, so a change to any
// of them resets planner anti-spin counters while new landings or friction do not.
export function buildPlannerSteeringBlock(steering: Steering, input: PlannerSteeringInput = {}): Readonly<{ text: string; steeringHash: string }> {
  const limit = input.maxBytes ?? 24 * 1024;
  const share = Math.floor(limit / 5);
  const sections: string[] = [];
  if (steering.ambition?.text) sections.push(`## Ambition\n\n${clip(steering.ambition.text, share)}`);
  if (steering.hills?.text) sections.push(`## Hills\n\n${clip(steering.hills.text, share)}`);
  if (steering.constraints?.text) sections.push(`## Constraints\n\n${clip(steering.constraints.text, share)}`);
  const landings = (input.recentLandings ?? []).slice(0, 20).map(line => `- ${sanitizeText(line, 300).replace(/\n/g, ' ')}`);
  if (landings.length) sections.push(`## Recent landings\n\n${clip(landings.join('\n'), share)}`);
  const friction = (input.friction ?? []).slice(0, 20).map(({ id, reason }) => `- ${sanitizeText(id, 128)}: ${sanitizeText(reason, 300).replace(/\n/g, ' ')}`);
  if (friction.length) sections.push(`## Friction\n\n${clip(friction.join('\n'), share)}`);
  sections.push(`## Protected paths\n\nGoals must not edit: ${steering.protectedPaths.join(', ')}`);
  return Object.freeze({ text: clip(`# Repository steering\n\n${sections.join('\n\n')}`, limit), steeringHash: steering.steeringHash });
}

const strictness: Readonly<Record<LandingMode, number>> = { land: 0, pr: 1, human: 2, off: 3 };

export function stricterLanding(a: LandingMode, b: LandingMode): LandingMode {
  return strictness[b] > strictness[a] ? b : a;
}

export type LandingDecision = Readonly<{ mode: LandingMode; reasons: readonly string[] }>;

// Picks the strictest landing mode (land < pr < human < off) from the base config, matching path rules, any touched
// protected path, and the self-autonomy setting when the engine is changing its own repository.
export function resolveLandingMode(input: Readonly<{
  paths: readonly string[];
  config: Pick<SteeringConfig, 'landing' | 'pathRules' | 'selfAutonomy'>;
  protectedPaths?: readonly string[];
  selfTarget?: boolean;
  goalApproval?: 'auto' | 'human';
}>): LandingDecision {
  let mode = input.config.landing;
  const reasons = [`config landing is ${mode}`];
  const apply = (next: LandingMode, reason: string): void => {
    if (strictness[next] > strictness[mode]) {
      mode = next;
      reasons.push(reason);
    }
  };
  for (const path of input.paths) {
    for (const rule of input.config.pathRules) {
      if (pathMatchesRule(path, rule.path)) apply(rule.landing, `path rule ${rule.path} requires ${rule.landing} for ${path}`);
    }
  }
  for (const path of protectedPathsTouched(input.paths, input.protectedPaths ?? defaultProtectedPaths)) {
    apply('human', `protected steering path ${path} requires human`);
  }
  if (input.selfTarget && input.config.selfAutonomy) apply(input.config.selfAutonomy.landing, `self-autonomy requires ${input.config.selfAutonomy.landing}`);
  if (input.goalApproval === 'human') apply('human', 'goal approval is human');
  return Object.freeze({ mode, reasons: Object.freeze(reasons) });
}
