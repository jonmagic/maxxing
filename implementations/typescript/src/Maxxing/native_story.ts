import { randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { landedGoalIds, readLandings } from './native_landings.ts';
import type { GitRunner, Landing, LandingHistory } from './native_landings.ts';
import { readEvents, readEvidenceJournal } from './native_operator_state.ts';
import type { EventRecord } from './native_operator_state.ts';
import { loadRunGoals } from './native_status.ts';
import type { StatusGoals } from './native_status.ts';
import { loadScorecard, scorecardEvents, type Scorecard } from './native_scorecard.ts';
import { goalTiming, timingMarkdown, type GoalTiming } from './native_goal_timing.ts';

// Velocity is measured from the latest Git landing. The optional scorecard uses
// a separate, operator-specified interval and only prices closed windows.
export type StoryLanding = Readonly<{
  commit: string;
  date: string;
  goalId: string;
  subject: string;
  firstTry?: boolean;
  files: number;
  added: number;
  deleted: number;
}>;
export type Count = Readonly<{ name: string; count: number }>;
export type FailureSignature = Readonly<{ signature: string; count: number; goalIds: readonly string[] }>;
export type HillProgress = Readonly<{ hill: string; landed: number; total: number }>;
export type Stagnation = Readonly<{ stagnant: boolean; signals: readonly string[] }>;
export type Story = Readonly<{
  version: 1;
  scorecard?: Scorecard;
  goalTiming?: GoalTiming;
  timingUnavailable?: string;
  branch?: string;
  tip?: string;
  through?: string;
  totals: Readonly<{ landings: number; firstTry: number; firstTryRate: number | null; failedAttempts: number; rolledBack: number }>;
  velocity: Readonly<{ last7Days: number; last30Days: number; perWeek: number | null }>;
  timeline: readonly StoryLanding[];
  failures: Readonly<{ categories: readonly Count[]; signatures: readonly FailureSignature[] }>;
  hills: readonly HillProgress[];
  stagnation: Stagnation;
}>;
export type StoryInput = Readonly<{ history: LandingHistory; events: readonly EventRecord[]; goals?: StatusGoals; timelineLimit?: number }>;

const day = 24 * 60 * 60;
export const stagnationWindow = 5;

function isoDate(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function top(counts: ReadonlyMap<string, number>, limit: number): Count[] {
  return [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, limit).map(([name, count]) => Object.freeze({ name, count }));
}

// Collapses volatile details so the same failure seen on different attempts groups together.
export function failureSignature(summary: string): string {
  return summary.toLowerCase()
    .replace(/\b[0-9a-f]{7,64}\b/g, '<sha>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

// Flags a run that keeps landing without moving forward. Each signal looks only at the latest landings, so a project
// that recovers stops being flagged without manual reset.
export function detectStagnation(landings: readonly Landing[], events: readonly EventRecord[]): Stagnation {
  const recent = landings.slice(0, stagnationWindow);
  if (recent.length < stagnationWindow) return Object.freeze({ stagnant: false, signals: Object.freeze([]) });
  const signals: string[] = [];
  const shared = recent.slice(1).reduce((common, landing) => {
    const paths = new Set(landing.files.map(file => file.path));
    return new Set([...common].filter(path => paths.has(path)));
  }, new Set(recent[0].files.map(file => file.path)));
  if (shared.size) signals.push(`last ${stagnationWindow} landings all touched ${[...shared].sort().slice(0, 3).join(', ')}`);
  const added = recent.reduce((sum, landing) => sum + landing.files.reduce((total, file) => total + file.added, 0), 0);
  const deleted = recent.reduce((sum, landing) => sum + landing.files.reduce((total, file) => total + file.deleted, 0), 0);
  // Heavy churn whose additions and deletions cancel out usually means the same lines are being rewritten.
  if (added + deleted >= 20 && Math.abs(added - deleted) * 10 <= added + deleted) {
    signals.push(`last ${stagnationWindow} landings changed ${added + deleted} lines with net ${added - deleted}`);
  }
  const since = recent[recent.length - 1].time * 1000;
  const failed = events.filter(event => event.kind === 'attempt.failed' && Date.parse(event.ts) >= since).length;
  if (failed >= 2 * stagnationWindow) signals.push(`${failed} failed attempts during the last ${stagnationWindow} landings`);
  return Object.freeze({ stagnant: signals.length > 0, signals: Object.freeze(signals) });
}

export function buildStory(input: StoryInput): Story {
  const { history, events } = input;
  const landings = history.landings;
  const firstTryByCommit = new Map(events.filter(event => event.kind === 'goal.landed' && event.commit && typeof event.firstTry === 'boolean')
    .map(event => [event.commit as string, event.firstTry as boolean]));
  const known = landings.filter(landing => firstTryByCommit.has(landing.commit));
  const firstTry = known.filter(landing => firstTryByCommit.get(landing.commit)).length;
  const latest = landings[0]?.time;
  const oldest = landings[landings.length - 1]?.time;
  const within = (seconds: number): number => latest === undefined ? 0 : landings.filter(landing => landing.time > latest - seconds).length;
  const spanWeeks = latest !== undefined && oldest !== undefined && latest > oldest ? (latest - oldest) / (7 * day) : 0;

  const failures = events.filter(event => event.kind === 'attempt.failed');
  const categories = new Map<string, number>();
  const signatures = new Map<string, { count: number; goalIds: Set<string> }>();
  for (const event of failures) {
    const category = event.category ?? 'uncategorized';
    categories.set(category, (categories.get(category) ?? 0) + 1);
    const signature = failureSignature(event.summary);
    const entry = signatures.get(signature) ?? { count: 0, goalIds: new Set<string>() };
    entry.count++;
    if (event.goalId) entry.goalIds.add(event.goalId);
    signatures.set(signature, entry);
  }

  const goals = input.goals?.goals ?? [];
  const landed = landedGoalIds(landings, goals);
  const hills = new Map<string, { landed: number; total: number }>();
  for (const goal of goals) {
    const hill = goal.hill ?? 'unassigned';
    const entry = hills.get(hill) ?? { landed: 0, total: 0 };
    entry.total++;
    if (landed.has(goal.id)) entry.landed++;
    hills.set(hill, entry);
  }

  return Object.freeze({
    version: 1,
    ...(history.branch ? { branch: history.branch } : {}),
    ...(history.tip ? { tip: history.tip } : {}),
    ...(latest === undefined ? {} : { through: new Date(latest * 1000).toISOString() }),
    totals: Object.freeze({
      landings: landings.length, firstTry, firstTryRate: known.length ? Math.round(1000 * firstTry / known.length) / 10 : null,
      failedAttempts: failures.length, rolledBack: history.rolledBack.length,
    }),
    velocity: Object.freeze({
      last7Days: within(7 * day), last30Days: within(30 * day),
      perWeek: spanWeeks >= 1 ? Math.round(10 * landings.length / spanWeeks) / 10 : null,
    }),
    timeline: Object.freeze(landings.slice(0, input.timelineLimit ?? 50).map(landing => Object.freeze({
      commit: landing.commit, date: isoDate(landing.time), goalId: landing.goalId, subject: landing.subject,
      ...(firstTryByCommit.has(landing.commit) ? { firstTry: firstTryByCommit.get(landing.commit) } : {}),
      files: landing.files.length,
      added: landing.files.reduce((sum, file) => sum + file.added, 0),
      deleted: landing.files.reduce((sum, file) => sum + file.deleted, 0),
    }))),
    failures: Object.freeze({
      categories: Object.freeze(top(categories, 5)),
      signatures: Object.freeze([...signatures].sort(([a, x], [b, y]) => y.count - x.count || a.localeCompare(b)).slice(0, 5)
        .map(([signature, entry]) => Object.freeze({ signature, count: entry.count, goalIds: Object.freeze([...entry.goalIds].sort()) }))),
    }),
    hills: Object.freeze([...hills].sort(([a], [b]) => a.localeCompare(b)).map(([hill, entry]) => Object.freeze({ hill, ...entry }))),
    stagnation: detectStagnation(landings, events),
  });
}

export type LoadStoryInput = Readonly<{ target: string; stateDir: string; goalsSource?: string; git?: GitRunner; limit?: number; timelineLimit?: number; scorecard?: string }>;

export function loadStory(input: LoadStoryInput): Story {
  const history = readLandings(input.target, { ...(input.git ? { git: input.git } : {}), limit: input.limit ?? 5000 });
  if (history.error) throw new Error(history.error);
  const goals = loadRunGoals(input.stateDir, input.goalsSource);
  if (goals.error) throw new Error(goals.error);
  // Ordinary stories tolerate a partial journal, but a missing failure or retry would bias timing.
  let events: EventRecord[];
  let timingUnavailable: string | undefined;
  if (input.scorecard !== undefined) events = scorecardEvents(input.stateDir);
  else {
    try {
      events = readEvidenceJournal(input.stateDir) ?? [];
    } catch (error) {
      if (!(error instanceof Error) || !/^(Incomplete event journal|Invalid event record|Invalid native contract:|Unsafe resilience state file)/.test(error.message)) throw error;
      timingUnavailable = 'The event journal is incomplete, invalid or outside the private evidence limits.';
      events = readEvents(input.stateDir);
    }
  }
  const story = buildStory({ history, events, goals,
    ...(input.timelineLimit === undefined ? {} : { timelineLimit: input.timelineLimit }) });
  return Object.freeze({ ...story, ...(timingUnavailable ? { timingUnavailable } : { goalTiming: goalTiming(input.stateDir, history, events, goals) }),
    ...(input.scorecard === undefined ? {} : { scorecard: loadScorecard(input.scorecard, input.stateDir, history, events) }) });
}

function inline(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/([\\`*_[\]<>|])/g, '\\$1');
}

export function formatStoryMarkdown(story: Story): string {
  const lines: string[] = ['# Development story', ''];
  const rate = story.totals.firstTryRate === null ? '' : `, ${story.totals.firstTryRate}% on the first try`;
  const where = story.tip ? `${story.branch ? `\`${inline(story.branch)}\`` : 'Detached HEAD'} at \`${story.tip.slice(0, 12)}\`` : 'No Git history';
  lines.push(`${where}${story.through ? ` through ${story.through.slice(0, 10)}` : ''}. ` +
    `${story.totals.landings} landings${rate}, ${story.totals.failedAttempts} failed attempts, ${story.totals.rolledBack} rolled back.`, '');
  if (story.scorecard) {
    const s = story.scorecard;
    lines.push('## Verified progress', '', `${s.from} to ${s.until} (exclusive): ${s.attempts} attempts, ${s.failedAttempts} failed.`,
      '', `${s.verifiedOutcomes} verified outcome${s.verifiedOutcomes === 1 ? '' : 's'}, ${s.unverifiedOutcomes} unverified. Billed USD: ${s.billedUsd ?? 'unknown'}. Verified outcomes per billed USD: ${s.verifiedPerUsd ?? 'unknown'}.`, '');
  }
  if (story.goalTiming) lines.push(...timingMarkdown(story.goalTiming));
  if (story.timingUnavailable) lines.push('## Goal timing', '', `Unavailable: ${story.timingUnavailable}`, '');
  lines.push('## Velocity', '', `- Last 7 days: ${story.velocity.last7Days} landings`, `- Last 30 days: ${story.velocity.last30Days} landings`);
  if (story.velocity.perWeek !== null) lines.push(`- Average: ${story.velocity.perWeek} landings per week`);
  lines.push('');
  if (story.hills.length) {
    lines.push('## Hills', '', '| Hill | Landed | Goals |', '| --- | ---: | ---: |');
    for (const hill of story.hills) lines.push(`| ${inline(hill.hill)} | ${hill.landed} | ${hill.total} |`);
    lines.push('');
  }
  lines.push('## Recent landings', '');
  if (!story.timeline.length) lines.push('No landings yet.');
  for (const landing of story.timeline) {
    const tag = landing.firstTry === true ? ' (first try)' : landing.firstTry === false ? ' (after retries)' : '';
    lines.push(`- ${landing.date} \`${landing.commit.slice(0, 7)}\` **${inline(landing.goalId)}**: ${inline(landing.subject)}${tag}, +${landing.added}/-${landing.deleted} in ${landing.files} files`);
  }
  lines.push('', '## Friction', '');
  if (!story.failures.categories.length) lines.push('No failed attempts recorded.');
  for (const category of story.failures.categories) lines.push(`- ${inline(category.name)}: ${category.count}`);
  if (story.failures.signatures.length) {
    lines.push('', 'Most common failures:', '');
    for (const entry of story.failures.signatures) lines.push(`- ${entry.count}x \`${entry.signature.replace(/`/g, "'")}\`${entry.goalIds.length ? ` (${entry.goalIds.map(inline).join(', ')})` : ''}`);
  }
  lines.push('', '## Stagnation', '');
  if (!story.stagnation.signals.length) lines.push('No stagnation signals.');
  for (const signal of story.stagnation.signals) lines.push(`- ${inline(signal)}`);
  return `${lines.join('\n')}\n`;
}

export function formatStoryJson(story: Story): string {
  return `${JSON.stringify(story, null, 2)}\n`;
}

export type StoryFormat = 'md' | 'json';

export function formatStory(story: Story, format: StoryFormat): string {
  if (format === 'md') return formatStoryMarkdown(story);
  if (format === 'json') return formatStoryJson(story);
  throw new Error(`Unknown story format ${JSON.stringify(format)}; use md or json`);
}

// Writes a publishable copy atomically. The parent directory must exist, and an existing symlink or directory at the
// destination is refused rather than followed.
export function writeStory(path: string, text: string): void {
  const directory = dirname(path);
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Directory does not exist: ${directory}`);
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error(`Refusing to replace a non-regular file: ${path}`);
  const temporary = join(directory, `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
