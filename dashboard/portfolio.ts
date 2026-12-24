// Read the operator's private signals locally. Only this small projection reaches the viewer.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJson } from '../implementations/typescript/src/Maxxing/native_contracts.ts';
import { alive, readBounded, readTail, runStatus } from './status.ts';

const reserved = new Set(['dispatch','waiting','supervision','feedback','conversation','constructor','prototype']);
type Project = { slug: string; name: string };

// Only the private operator registry can expose a project. Check the open descriptor so
// replacing the registry between refreshes cannot bypass the size or permission checks.
async function registry(root: string): Promise<Project[]> {
  const dir = await lstat(root);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) throw new Error('Unsafe portfolio');
  const cap = 16 * 1024;
  const file = await open(join(root,'projects.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o077) || info.size > cap) {
      throw new Error('Unsafe registry');
    }
    const { bytesRead, buffer } = await file.read(Buffer.alloc(cap + 1), 0, cap + 1, 0);
    if (bytesRead !== info.size) throw new Error('Registry changed during read');
    const items = parseJson(buffer.toString('utf8', 0, bytesRead));
    if (!Array.isArray(items) || items.length > 32) throw new Error('Invalid registry');
    const seen = new Set<string>();
    return items.map(item => {
      const { slug, name } = item ?? {};
      if (typeof slug !== 'string' || slug.length > 64 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(slug) ||
          reserved.has(slug) || seen.has(slug) || typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(name) ||
          name.endsWith(' ') || Object.keys(item).length !== 2) throw new Error('Invalid project');
      seen.add(slug);
      return { slug, name };
    });
  } finally {
    await file.close();
  }
}

const fixed = (value: unknown, choices: string[]) => typeof value === 'string' && choices.includes(value) ? value : null;
const slug = (s: unknown) => typeof s === 'string' && /^[a-z][a-z0-9-]{0,95}$/.test(s) ? s : null;
const stamp = (s: unknown) => typeof s === 'string' && Number.isFinite(Date.parse(s)) ? Date.parse(s) : null;
const directory = async (path: string) => (await lstat(path).catch(() => null))?.isDirectory();
const present = async (path: string) => !!(await lstat(path).catch(() => null));
async function signal(path: string) {
  try { return JSON.parse(await readBounded(path, 32768, false) ?? '') ?? {}; } catch { return {}; }
}

// Only explicit operator mappings may leave the machine. Never follow a URL from a goal.
function viewerThread(value: unknown) {
  if (!value || typeof value !== 'object') return null;
  const { title, environmentId, threadId } = value as Record<string, unknown>;
  if (typeof title !== 'string' || !/^[^\p{Cc}\p{Cf}<>]{1,100}$/u.test(title) || !title.trim() ||
      typeof environmentId !== 'string' || !/^[\w-]{1,80}$/.test(environmentId) ||
      typeof threadId !== 'string' || !/^[\w:%-]{1,240}$/.test(threadId)) return null;
  return { title: title.trim(), href: `https://app.t3.codes/threads/${environmentId}/${encodeURIComponent(threadId)}` };
}

// Use only short executable names in the admitted process group. Never read arguments.
const tools = new Map([
  ['xcodebuild','Xcode build or tests'], ['swift-driver','Swift driver'], ['swiftc','Swift compiler'], ['swift-frontend','Swift compiler'],
  ['xctest','XCTest'], ['simctl','Simulator'], ['dotnet','.NET'], ['ffmpeg','Media processing'],
  ['python3','Python'], ['python','Python'], ['node','Node.js'], ['git','Git'],
  ['copilot','Copilot'], ['codex','Codex'], ['claude','Claude'],
]);
async function processLabels(pid: number): Promise<string[]> {
  if (process.platform !== 'darwin' || !Number.isSafeInteger(pid) || pid <= 0) return [];
  try {
    const { stdout } = await promisify(execFile)('/bin/ps', ['-g', String(pid), '-o', 'pgid=,ucomm='],
      { timeout: 1000, maxBuffer: 16384, env: { LC_ALL: 'C' } });
    const seen = new Set<string>();
    for (const line of stdout.split('\n')) {
      const [group, command] = line.trim().split(/\s+/);
      const name = tools.get(command?.toLowerCase());
      if (group === String(pid) && name) seen.add(name);
    }
    return [...seen];
  } catch { return []; }
}

async function supervision(root: string, projects: string[]) {
  const dir = join(root, 'supervision');
  const summary = { started: null as number | null, finished: null as number | null,
    pending: {} as Partial<Record<string, number>>, github: {} as Partial<Record<string, string>> };
  if (!await directory(dir)) return summary;
  const names = (await readdir(dir)).filter(n => /^\d{8}T\d{6}Z-[a-f0-9]{32}\.md$/.test(n)).sort().reverse();
  for (const name of names.slice(0, 12)) {
    const body = await readBounded(join(dir, name), 256 * 1024, true).catch(() => null);
    if (!body) continue;
    if (name === names[0]) summary.started = stamp(/^# Started (\S+)/.exec(body)?.[1]);
    const finish = /^## Finished (\S+)/m.exec(body);
    if (!finish) continue;
    summary.finished = stamp(finish[1]);
    const [record, index] = body.slice(finish.index).split('\n## Discovery index\n');
    for (const project of projects) {
      if (index?.trimEnd().endsWith('End discovery index')) {
        summary.pending[project] = index.split('\n').filter(line => line.startsWith('Pending ' + project + ' ')).length;
      }
      const line = record.split('\n').find(row => row.startsWith('GitHub ' + project + ' '));
      summary.github[project] = fixed(line?.split(' ')[2], ['pushed','current','diverged','held']) ?? 'unknown';
    }
    break;
  }
  return summary;
}

async function waiting(root: string, projects: string[]) {
  const dir = join(root, 'waiting');
  if (!await directory(dir)) return [];
  const files = (await readdir(dir)).filter(n => /^\d+-[0-9a-f]{32}$/.test(n)).sort().slice(0, 32);
  const { lines } = await readTail(join(root, 'admissions.jsonl'));
  const byTicket = new Map<string, { project: string; kind: string }>();
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (row.event === 'queued' && projects.includes(row.project) && ['live','local'].includes(row.kind)) {
        byTicket.set(row.ticket, { project: row.project, kind: row.kind });
      }
    } catch { /* An incomplete tail is not a claim. */ }
  }
  return files.map(n => byTicket.get(n.split('-')[1]));
}

export async function collectPortfolio(root: string) {
  if (!await directory(root)) throw new Error('Portfolio unavailable');
  const entries = await registry(root).catch(() => { throw new Error('Portfolio unavailable'); });
  const projects = entries.map(item => item.slug);
  const [dispatch, visits, queue, slots, stopped, threads] = await Promise.all([
    directory(join(root,'dispatch')).then(ok => ok ? signal(join(root,'dispatch/status.json')) : {}),
    supervision(root, projects), waiting(root, projects), Promise.all([1,2,3].map(n => signal(join(root, 'slot-' + n + '.json')))),
    present(join(root,'PAUSE')), signal(join(root,'viewer-threads.json')),
  ]);
  const time = Date.now();
  const workerAt = stamp(dispatch.at);
  const online = !!workerAt && time >= workerAt && time - workerAt < 90000 && alive(dispatch.pid);
  const active = slots.filter(s => projects.includes(s.project) && (s.kind === 'local' || s.kind === 'live')
    && typeof s.at === 'number' && time >= s.at * 1000 && time - s.at * 1000 < 35000 && alive(s.owner) && alive(s.pid));
  const lanes = await Promise.all(entries.map(async ({slug: project, name}) => {
    const base = join(root, project);
    const state = join(base, 'state');
    const store = join(base, 'target.git');
    const manifest = join(base, 'steering/.maxxing/goals');
    const slot = active.find(s => s.project === project);
    const tickets = queue.flatMap((t,i) => t?.project === project ? [{ kind:t.kind, position:i+1 }] : []);
    const worker = online ? fixed(dispatch.projects?.[project], ['operator-owned','provider-cooldown','changed-base',
      'changed-inputs','inspect-status','inspect-attempt','await-review','retry-wait','PROVIDER-HOLD','no-ready-goal']) : null;
    const common = { project, name, worker, thread: viewerThread(threads[project]),
      tools: slot ? await processLabels(slot.pid) : [], tickets, queued: tickets[0]?.position ?? null,
      selected: online && Array.isArray(dispatch.selected) && dispatch.selected.includes(project),
      job: fixed(slot?.kind, ['local','live']), throttled: slot?.throttled === true };
    for (const path of [base, state, store, join(base,'steering'), join(base,'steering/.maxxing'), manifest]) {
      if (!await directory(path)) return { ...common, error: true as const };
    }
    const run = await runStatus({ store, state, manifest }, project);
    if (run.error) return { ...common, error: true as const };
    const attempt = run.engine.active;
    const hold = await present(join(base, 'WORKER-HOLD'));
    const paused = stopped || await present(join(base,'PAUSE')) || !!run.engine.paused;
    const last = run.landings[0];
    const observed = Date.now();
    const [latest, deferred] = run.engine.events;
    const budgetUntil = latest?.kind === 'plan.skipped' && latest.category === 'budget-exhausted' &&
      deferred?.kind === 'goal.deferred' && deferred.retryAt && deferred.retryAt > observed ? deferred.retryAt : null;
    return { ...common, budgetUntil, error: false as const, hold, paused, draining: !!run.engine.draining, engine: run.engine.state,
      attempt: attempt && { live: attempt.live && !!attempt.updatedAt && observed >= attempt.updatedAt && observed - attempt.updatedAt < 35000,
        baseline: attempt.phase === 'health-checking' && !run.engine.events.some(e => e.attemptId === attempt.attemptId && e.kind === 'review.finished' && e.outcome === 'approved'), goal: slug(attempt.goalId), since: attempt.startedAt,
        phase: fixed(attempt.phase, ['building','checking','reviewing','health-checking','health','landing','planning','repairing','preparing','awaiting-approval','rolling-back']) },
      attention: run.needsYou.toSorted((a,b) => Number(b.kind === 'approval') - Number(a.kind === 'approval'))
        .slice(0, 4).map(n => ({ kind: n.kind, goal: slug(n.goalId) })),
      total: run.goals.length, landed: run.stats.landed, ready: run.goals.filter(g => g.state === 'ready').length,
      next: slug(run.goals.find(g => g.state === 'ready')?.id),
      last: last ? { commit: last.commit, time: last.time, goal: slug(last.goal) } : null,
      events: run.engine.events.flatMap(e => {
        if (e.kind === 'plan.skipped' && e.category === 'budget-exhausted') return [];
        const kind = fixed(e.kind, ['goal.deferred','goal.landed','goal.escalated','attempt.started','attempt.failed','review.finished',
          'check.finished','health.finished','approval.requested','engine.started','goal.queued','action.applied']);
        return kind ? [{ kind, ts: e.ts, goal: slug(e.goalId), outcome: fixed(e.outcome, ['rejected','approved','passed','failed']) }] : [];
      }).slice(0, 7),
    };
  }));
  return { time, online, workerAt, visits, lanes, queueSize: queue.length };
}
export type Portfolio = Awaited<ReturnType<typeof collectPortfolio>>;
