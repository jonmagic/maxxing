// Read the operator's private signals locally. Only this small projection reaches the viewer.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJson } from '../implementations/typescript/src/Maxxing/native_contracts.ts';
import { projectDelivery } from './delivery.ts';
import { ownership } from './ownership.ts';
import { alive, readBounded, readTail, runStatus } from './status.ts';

const maxProjects = 32;
// The escalation reason and provider output stay private. Even a well-formed
// category from a project file may be arbitrary text.
const stopReasons = new Map<string,string>([
  ['parked','Attempt limit reached'], ['interrupted','Attempt interrupted'],
  ['hung','No progress before the watchdog stopped the attempt'],
  ['livelock','Repeated work without progress'], ['oscillation','Repeated failure pattern'],
  ['timeout','Time limit reached'], ['check-failed','Required check failed'],
  ['review-rejected','Independent review rejected the change'], ['review-invalid','Invalid review response'],
  ['health-failed','Health check failed'], ['protected-path','Protected path'],
  ['no-change','No change produced'], ['rebase-conflict','Rebase conflict'],
  ['patch-failed','Patch failed'], ['operator-rejected','Operator rejected the change'],
  ['landed-reversal','Landing reversed'],
]);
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
    if (!Array.isArray(items) || items.length > maxProjects) throw new Error('Invalid registry');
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

async function admissions(root: string, projects: string[]) {
  const dir = join(root, 'waiting');
  const files = (await directory(dir) ? await readdir(dir) : []).filter(n => /^\d+-[0-9a-f]{32}$/.test(n)).sort().slice(0, 32);
  const { lines } = await readTail(join(root, 'admissions.jsonl'));
  const starts = new Map<string, number>();
  const byTicket = new Map<string, { project: string; kind: string }>();
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (row.event === 'start' && row.kind === 'live' && projects.includes(row.project) &&
          typeof row.ticket === 'string' && stamp(row.at)) starts.set(row.project + '/' + row.ticket, stamp(row.at)!);
      if (row.event === 'queued' && projects.includes(row.project) && ['live','local'].includes(row.kind)) {
        byTicket.set(row.ticket, { project: row.project, kind: row.kind });
      }
    } catch { /* An incomplete tail is not a claim. */ }
  }
  return { starts, queue: files.map(n => byTicket.get(n.split('-')[1])) };
}

export async function collectPortfolio(root: string) {
  if (!await directory(root)) throw new Error('Portfolio unavailable');
  const entries = await registry(root).catch(() => { throw new Error('Portfolio unavailable'); });
  const projects = entries.map(item => item.slug);
  const dispatch = await directory(join(root,'dispatch')) ? await signal(join(root,'dispatch/status.json')) : {};
  // Older workers supported three slots and did not publish their limit.
  const maxLive = Number.isInteger(dispatch.maxLive) && dispatch.maxLive > 0 && dispatch.maxLive <= maxProjects
    ? dispatch.maxLive : 3;
  const [visits, { queue, starts }, slots, stopped, threads] = await Promise.all([
    supervision(root, projects), admissions(root, projects),
    Promise.all(Array.from({length:maxLive}, (_,i) => signal(join(root, 'slot-' + (i+1) + '.json')))),
    present(join(root,'PAUSE')), signal(join(root,'viewer-threads.json')),
  ]);
  const time = Date.now();
  const workerAt = stamp(dispatch.at);
  const online = !!workerAt && time >= workerAt && time - workerAt < 90000 && alive(dispatch.pid);
  const measured = online ? dispatch.admission?.capacity : undefined;
  const single = await present(join(root,'SINGLE-SLOT'));
  const admissionLimit = Number.isInteger(measured) && measured >= 0 && measured <= maxLive
    ? Math.min(measured, single ? 1 : maxLive) : null;
  const limiting = admissionLimit === null || admissionLimit === maxLive ? null :
    single && admissionLimit === 1 ? 'single-slot' : fixed(dispatch.admission.reason,['memory','cpu','load','swap','disk','thermal']);
  const active = slots.filter(s => projects.includes(s.project) && (s.kind === 'local' || s.kind === 'live')
    && typeof s.at === 'number' && time >= s.at * 1000 && time - s.at * 1000 < 35000 && alive(s.owner) && alive(s.pid));
  const lanes = await Promise.all(entries.map(async ({slug: project, name}) => {
    const base = join(root, project);
    const state = join(base, 'state');
    const store = join(base, 'target.git');
    // Dispatch reads the supervised steering tree after the MAXXING handoff.
    const supervised = project === 'maxxing' && Array.isArray(dispatch.supervised) && dispatch.supervised.includes(project);
    const campaign = supervised ? join(base, 'supervised') : base;
    const manifest = join(campaign, 'steering/.maxxing/goals');
    const slot = active.find(s => s.project === project);
    const tickets = queue.flatMap((t,i) => t?.project === project ? [{ kind:t.kind, position:i+1 }] : []);
    const enrolled = online && Array.isArray(dispatch.enrolled) && dispatch.enrolled.includes(project);
    const registration = enrolled ? await signal(join(root, 'dispatch', project + '.json')) : {};
    const discovery = typeof registration.discovery === 'string' && /^[a-f0-9]{64}$/.test(registration.discovery);
    const rawStage = online ? dispatch.projects?.[project] : null;
    const stage = online && dispatch.projects?.portfolio === 'inspect-registry' ? 'registry-unavailable' :
      ['inspect-TimeoutExpired','inspect-CalledProcessError'].includes(rawStage) ? 'status-unavailable' :
      discovery && rawStage === 'discover' ? 'plan' : rawStage;
    const worker = fixed(stage, ['operator-owned','bootstrap-pending','provider-cooldown','delivery','planner-cooldown','plan','recover','dispatch','rest',
      'empty-pass-limit','escalations-pending','startup-wait','socket-wait','decision','probe','inspect-startup','inspect-startup-limit','inspect-recovery','inspect-evidence','inspect-interruption','changed-base',
      'changed-inputs','inspect-status','inspect-attempt','await-review','retry-wait','PROVIDER-HOLD','no-ready-goal',
      'registry-unavailable','status-unavailable']) ??
      (typeof stage==='string' && stage.startsWith('inspect-') ? 'inspect-status' : null);
    // Enrollment persists while the worker is cooling down or stopped for inspection.
    const autonomous = discovery || (online && supervised);
    const capacity = stage && !['WORKER-HOLD','PAUSE','paused.json','drain.json'].includes(stage) &&
      (!worker || ['plan','recover','dispatch','probe'].includes(worker)) && admissionLimit !== null &&
      (admissionLimit <= active.length || admissionLimit <= (dispatch.selected?.length ?? 0)) ? limiting : null;
    const wake = dispatch.maxxingWake;
    const wakeAt = worker && project === 'maxxing' && wake?.scope === project && wake.reason === worker &&
      wake.kind === 'timer' && Number.isSafeInteger(wake.at) && wake.at > time && wake.at <= time + 86400000 ? wake.at as number : null;
    const common = { project, name, worker, wakeAt, autonomous, enrolled, capacity, handoff:dispatch.handoff===project, thread: viewerThread(threads[project]),
      tools: slot ? await processLabels(slot.pid) : [], tickets, queued: tickets[0]?.position ?? null,
      selected: online && Array.isArray(dispatch.selected) && dispatch.selected.includes(project),
      job: fixed(slot?.kind, ['local','live']), throttled: slot?.throttled === true };
    for (const path of [base, state, store, ...(supervised ? [campaign] : []), join(campaign,'steering'), join(campaign,'steering/.maxxing'), manifest]) {
      if (!await directory(path)) return { ...common, error: true as const };
    }
    const [run, attribution] = await Promise.all([runStatus({ store, state, manifest }, project),ownership(root,project,time)]);
    if (run.error) return { ...common, error: true as const };
    const attempt = run.engine.active;
    const hold = await present(join(base, 'WORKER-HOLD'));
    const paused = stopped || await present(join(base,'PAUSE')) || !!run.engine.paused;
    const last = run.landings[0];
    const observed = Date.now();
    // A private landing that advances a finite enrollment still needs verification.
    // Use the live ref. A missing or unsafe ref proves nothing about delivery.
    const refs = join(store,'refs');
    const finite = enrolled && !supervised && !discovery && typeof registration.base === 'string' &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(registration.base);
    const tip = finite && last && run.goals.length && run.stats.landed === run.goals.length &&
      await directory(refs) && await directory(join(refs,'heads'))
      ? (await readBounded(join(refs,'heads/main'), 66, true).catch(() => undefined))?.trim() : undefined;
    let delivery: ReturnType<typeof projectDelivery> | undefined;
    if (project === 'maxxing' && supervised && last) {
      delivery = null;
      try {
        if (await directory(refs) && await directory(join(refs,'heads')) && await directory(join(base,'delivery'))) {
          const head = (await readBounded(join(refs,'heads/main'), 66, true))?.trim();
          const report = await readBounded(join(base,'delivery/delivery.json'), 1024*1024, true);
          if (head && head.startsWith(last.commit) && report) {
            const input = parseJson(report) as {rows: {candidate:string}[]};
            const receipt = await readBounded(join(state,'delivery-decision.json'),1024,true)
              .then(raw=>raw ? parseJson(raw) : undefined).catch(()=>undefined);
            const view = projectDelivery(input, head, observed, receipt);
            if (view) {
              const candidates = new Set(input.rows.map(r => r.candidate));
              if (candidates.size * 2 === input.rows.length &&
                  run.landings.every(l => [...candidates].some(id => id.startsWith(l.commit)))) delivery = view;
            }
          }
        }
      } catch { /* No current proof. Never substitute a historical visit. */ }
    }
    const pendingVerification = !!tip && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tip) &&
      tip !== registration.base && tip.startsWith(last.commit);
    // A slot heartbeat does not establish progress. Ignore time in the admission
    // queue and previous launches, and never infer permission to stop a process.
    const started = slot?.kind === 'live' && typeof slot.ticket === 'string'
      ? starts.get(project + '/' + slot.ticket) : undefined;
    const noRecentEvent = !!started && !attempt &&
      observed - Math.max(started, ...run.engine.events.map(e => e.ts)) >= 15 * 60_000;
    // A live watchdog can attest to activity, never to useful progress.
    const quiet = slot?.progress?.quietSeconds;
    const launcherBusy = noRecentEvent && slot?.progress?.observed === true && Number.isFinite(quiet) && quiet >= 0 && quiet < 60;
    const checkLauncher = noRecentEvent && !launcherBusy;
    // The engine can still run below-budget failures. Keep the failure history
    // while showing whether the worker can actually launch the queue.
    const runnable = run.goals.filter(g => g.state==='ready' || (g.state==='failed' && worker!=='inspect-attempt'));
    // Other launches must not resurface a parked goal. Only dependents make it a current blocker.
    const parked = run.needsYou.filter(n => n.kind!=='approval' && !n.blocksWork);

    const visibleParked = parked.slice(0,4);
    const [latest, deferred] = run.engine.events;
    const budgetUntil = latest?.kind === 'plan.skipped' && latest.category === 'budget-exhausted' &&
      deferred?.kind === 'goal.deferred' && deferred.retryAt && deferred.retryAt > observed ? deferred.retryAt : null;
    return { ...common, delivery, budgetUntil, pendingVerification, checkLauncher, launcherBusy, attribution, error: false as const, hold, paused, draining: !!run.engine.draining, engine: run.engine.state,
      attempt: attempt && { live: attempt.live && !!attempt.updatedAt && observed >= attempt.updatedAt && observed - attempt.updatedAt < 35000,
        baseline: attempt.phase === 'health-checking' && !run.engine.events.some(e => e.attemptId === attempt.attemptId && e.kind === 'review.finished' && e.outcome === 'approved'), goal: slug(attempt.goalId), since: attempt.startedAt,
        phase: fixed(attempt.phase, ['decision-recorded','building','checking','reviewing','health-checking','health','landing','planning','repairing','preparing','awaiting-approval','rolling-back']) },
      proposalHolds: run.planning.proposalHolds,
      decisionHistoryLimited: run.decisionHistoryLimited,
      parkedCount: parked.length,
      parked: visibleParked.map(n=>slug(n.goalId)),
      parkedReasons: Object.fromEntries(visibleParked.flatMap(n => {
        const goal = slug(n.goalId), reason = stopReasons.get(n.category);
        return goal && reason ? [[goal,reason]] : [];
      })),
      attention: run.needsYou.filter(n=>!parked.includes(n)).toSorted((a,b) => Number(b.kind === 'approval') - Number(a.kind === 'approval'))
        .slice(0, 4).map(n => ({ kind: n.kind, goal: slug(n.goalId) })),
      total: run.goals.length, landed: run.stats.landed, ready: runnable.length,
      next: slug(runnable[0]?.id),
      last: last ? { commit: last.commit, time: last.time, goal: slug(last.goal) } : null,
      events: run.engine.events.flatMap(e => {
        if (e.kind === 'plan.skipped' && e.category === 'budget-exhausted') return [];
        // Project only the outcome. Keep hypotheses, citations and IDs in their own project.
        if (e.kind === 'plan.finished' && e.outcome === 'finished' && e.category === 'empty' &&
            /^Research hypothesis explore-[a-f0-9]{20}$/.test(e.summary)) {
          return [{kind:'research.recorded', ts:e.ts, goal:null, outcome:null}];
        }
        if (e.kind === 'plan.finished' && e.outcome === 'finished' && (e.category === 'empty' || e.category === 'proposed')) {
          return [{kind: e.category === 'empty' ? 'plan.empty' : 'plan.proposed', ts:e.ts, goal:null, outcome:null}];
        }
        const kind = fixed(e.kind, ['goal.deferred','goal.landed','goal.escalated','attempt.started','attempt.failed','review.finished',
          'check.finished','health.finished','approval.requested','engine.started','goal.queued','action.applied','plan.finished','plan.failed','plan.skipped','proposal.admitted','proposal.held']);
        return kind ? [{ kind, ts: e.ts, goal: slug(e.goalId), outcome: fixed(e.outcome, ['rejected','approved','passed','failed']) }] : [];
      }).slice(0, 7),
    };
  }));
  const photo = await signal(join(root,'dispatch/photos.json'));
  const photos = projects.includes('japan') && stamp(photo.at) ? { at:stamp(photo.at), local:photo.local===true, shared:photo.shared===true, state:fixed(photo.state,['checked','permission','unavailable','timeout','hold','changed-inputs']) } : null;
  return { time, online, workerAt, maxLive, admissionLimit, visits, lanes, photos, queueSize: queue.length };
}
export type Portfolio = Awaited<ReturnType<typeof collectPortfolio>>;
