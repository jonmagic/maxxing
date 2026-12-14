import type { Detail, EngineEvent, GoalStatus, Landing, Mission, MissionGoal, NeedsYou, RunStatus, Status } from './status.ts';

const pollMs = 3000;
const triageVisible = 5;
const main = document.querySelector('main')!;
const drawer = document.querySelector('#drawer')!;
const meta = (name: string) => document.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? '';
const token = meta('maxxing-token');
const controls = new Set(meta('maxxing-controls').split(',').filter(Boolean));

let status: Status | undefined;
let serverId = '';
let connection: 'connecting' | 'live' | 'polling' | 'offline' = 'connecting';
let clockOffset = 0;
// Data older than ten polls, or a stream silent that long, is called stale.
const staleMs = pollMs * 10;
let heardAt = 0;
let confirmedAt = 0;
let shownFresh = '';
let freshNode: HTMLElement | undefined;
let showAllTriage = false;
type Activity = 'active' | 'attention' | 'idle';
let activityFilter: 'all' | Activity = 'all';
// Re-rendering replaces the page, so what a viewer opened is remembered here.
const opened = new Set<string>();
let inspecting: { target: string; goal: string } | undefined;
let note = '';

// Every dynamic value is set as text, never parsed as markup.
function el(tag: string, className = '', text = '', children: Node[] = []): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  node.append(...children);
  return node;
}

const pill = (state: string, text = state) => el('span', `pill ${state}`, text);

function ago(time: number | null, now: number): string {
  if (time === null) return 'never';
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  if (seconds < 90) return `${seconds}s ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 129600) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

function clock(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const pad = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  return `${hours > 0 ? `${hours}:` : ''}${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
}

const percent = (rate: number | null) => rate === null ? 'n/a' : `${Math.round(rate * 100)}%`;
const now = () => Date.now() + clockOffset;

type Freshness = { state: 'live' | 'polling' | 'stale' | 'disconnected' | 'connecting'; label: string; text: string };

function freshness(): Freshness {
  if (!status || !heardAt) return { state: 'connecting', label: 'Connecting', text: 'Waiting for the first update.' };
  const at = Date.now();
  const confirmed = `Last confirmed ${ago(confirmedAt, now())} (${new Date(confirmedAt).toISOString().slice(11, 19)} UTC)`;
  const ok = status.runs.filter(run => !run.error).length;
  const coverage = status.runs.length ? `Sources: ${ok} of ${status.runs.length} reporting.` : 'No sources configured.';
  const make = (state: Freshness['state'], label: string, note = ''): Freshness => ({ state, label, text: `${confirmed}. ${coverage}${note ? ` ${note}` : ''}` });
  if (connection === 'offline') return make('disconnected', 'Disconnected', 'Not responding. Showing the last update received.');
  if (at - heardAt > staleMs) return make('stale', 'Stale', 'Nothing has been heard recently, so this may be out of date.');
  if (now() - confirmedAt > staleMs) return make('stale', 'Stale', 'The connection is healthy, but the sources have not been re-read recently.');
  return make(connection === 'live' ? 'live' : connection === 'polling' ? 'polling' : 'connecting', connection === 'live' ? 'Live' : connection === 'polling' ? 'Polling' : 'Connecting');
}

function freshLine(): HTMLElement {
  const fresh = freshness();
  const node = el('p', 'banner fresh', '', [pill(fresh.state === 'live' ? 'completed' : fresh.state === 'polling' ? 'ready' : 'stale', fresh.label), el('span', '', ` ${fresh.text}`)]);
  node.setAttribute('data-fresh', fresh.state);
  freshNode = node;
  shownFresh = fresh.state;
  return node;
}

// A beat or snapshot proves the stream is alive; only newer collection times move the confirmed date.
function confirm(sent: number, collected: number): void {
  clockOffset = sent - Date.now();
  heardAt = Date.now();
  if (collected > confirmedAt) confirmedAt = collected;
}

function checkFreshness(): void {
  if (!status) return;
  if (connection === 'live' && Date.now() - heardAt > staleMs) {
    connection = 'polling';
    startPolling();
  }
  if (!freshNode) return;
  if (freshness().state !== shownFresh) render(status);
  else {
    const fresh = freshness();
    freshNode.replaceChildren(pill(fresh.state === 'live' ? 'completed' : fresh.state === 'polling' ? 'ready' : 'stale', fresh.label), el('span', '', ` ${fresh.text}`));
  }
}

function tick(): void {
  for (const node of document.querySelectorAll('[data-since]')) {
    node.textContent = clock(now() - Number(node.getAttribute('data-since')));
  }
  for (const node of document.querySelectorAll('[data-until]')) {
    const left = Number(node.getAttribute('data-until')) - now();
    node.textContent = left > 0 ? `retry in ${clock(left)}` : 'retrying soon';
  }
}

function goalRow(goal: GoalStatus): HTMLElement {
  const detail = goal.commit ?? (goal.failures > 0 ? `${goal.failures} failed ${goal.failures === 1 ? 'run' : 'runs'}` : '');
  return el('li', `goal ${goal.state}`, '', [
    pill(goal.state), el('span', 'id', goal.id), el('span', 'title', goal.title), el('span', 'detail', detail),
    ...(goal.revised ? [el('span', 'reason', 'The contract changed since an earlier landing, so this goal is not counted as landed.')] : []),
    ...(goal.reason ? [el('span', 'reason', goal.reason)] : []),
  ]);
}

function nowAndNext(run: RunStatus): HTMLElement {
  const { engine } = run;
  const lines: Node[] = [];
  const active = engine.active;
  if (active && engine.state !== 'stale') {
    const elapsed = el('span', 'clock', active.startedAt === null ? '' : clock(now() - active.startedAt));
    if (active.startedAt !== null) elapsed.setAttribute('data-since', String(active.startedAt));
    lines.push(el('div', 'line', '', [
      pill('active', active.phase), el('span', 'id', active.goalId),
      el('span', 'muted', `attempt ${active.attemptNumber} · ${active.strategy} · ${active.provider}${active.model ? `/${active.model}` : ''}`),
      elapsed,
    ]));
  } else if (engine.state === 'stale' && active) {
    lines.push(el('div', 'line', '', [
      pill('stale', 'stale'), el('span', 'id', active.goalId),
      el('span', 'muted', `The engine that started attempt ${active.attemptNumber} is no longer running.`),
    ]));
  }
  if (engine.paused) {
    lines.push(el('div', 'line', '', [pill('paused'), el('span', 'muted', engine.paused.reason ?? 'Paused by an operator')]));
  }
  if (engine.draining) lines.push(el('div', 'line', '', [pill('draining'), el('span', 'muted', 'Finishing the current attempt, then stopping')]));
  for (const provider of engine.providers) {
    if (provider.status === 'ok') continue;
    const until = el('span', 'detail', '');
    if (provider.backoffUntil !== null && provider.backoffUntil > now()) until.setAttribute('data-until', String(provider.backoffUntil));
    lines.push(el('div', 'line', '', [
      pill(provider.status === 'down' ? 'backoff' : 'degraded', `${provider.name} ${provider.status}`),
      el('span', 'muted', provider.lastCategory ? `${provider.consecutiveFailures} failures · ${provider.lastCategory}` : `${provider.consecutiveFailures} failures`),
      until,
    ]));
  }
  if (lines.length === 0) {
    const label = engine.state === 'blocked' ? 'Waiting for you' : engine.state === 'error' ? 'Unavailable' : 'Idle';
    lines.push(el('div', 'line', '', [pill(engine.state === 'blocked' ? 'blocked' : 'idle', label.toLowerCase()), el('span', 'muted', 'No attempt is running')]));
  }
  const next = run.goals.filter(goal => goal.state === 'ready').slice(0, 3);
  const live = engine.state === 'active' || engine.state === 'draining';
  return el('div', `now ${live ? 'active' : ''}`, '', [
    ...lines,
    ...(next.length ? [el('p', 'muted', `Next: ${next.map(goal => goal.id).join(', ')}`)] : []),
  ]);
}

function ships(run: RunStatus, time: number): HTMLElement {
  if (run.landings.length === 0) return el('p', 'muted', 'Nothing has landed yet.');
  return el('ul', '', '', run.landings.slice(0, 5).map((landing: Landing) => el('li', '', '', [
    el('span', landing.firstTry === true ? 'ok' : 'muted', landing.firstTry === true ? '✓ first try' : landing.firstTry === false ? 'retried' : '·'),
    el('code', '', landing.commit), el('span', 'id', landing.goal), el('span', 'title', landing.subject),
    el('span', 'detail', ago(landing.time, time)),
  ])));
}

function friction(run: RunStatus): HTMLElement {
  const total = run.stats.failures.reduce((sum, item) => sum + item.count, 0);
  return el('div', '', '', [
    el('p', '', `First try ${percent(run.stats.firstTryRate)} · ${run.stats.landed} landed · ${total} ${total === 1 ? 'failure' : 'failures'}`),
    ...(total ? [
      el('div', 'bar', '', run.stats.failures.map(item => {
        const part = el('i');
        part.style.width = `${(item.count / total) * 100}%`;
        part.title = `${item.category}: ${item.count}`;
        return part;
      })),
      el('p', 'muted', run.stats.failures.map(item => `${item.category} ${item.count}`).join(' · ')),
    ] : []),
    ...(run.engine.providers.length ? [el('p', '', '', run.engine.providers.flatMap(provider => [pill(provider.status, provider.name), document.createTextNode(' ')]))] : []),
  ]);
}

function feed(run: RunStatus, time: number): HTMLElement {
  const key = `${run.id}:feed`;
  const details = el('details', '', '', [
    el('summary', '', `Recent activity (${run.engine.events.length})`),
    el('ul', '', '', run.engine.events.map((event: EngineEvent) => el('li', '', '', [
      el('span', 'detail', ago(event.ts, time)),
      el('span', 'id', event.kind),
      ...(event.goalId ? [el('span', 'muted', event.goalId)] : []),
      ...(event.category ? [el('span', 'muted', event.category)] : []),
      el('span', 'reason', event.summary),
    ]))),
  ]);
  if (opened.has(key)) details.setAttribute('open', '');
  details.addEventListener('toggle', () => (details.hasAttribute('open') ? opened.add(key) : opened.delete(key)));
  return details;
}

async function post(action: string, body: Record<string, unknown>): Promise<boolean> {
  try {
    const response = await fetch(new URL(`api/actions/${action}`, import.meta.url), {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-maxxing-token': token }, body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({})) as { error?: string };
    note = response.ok ? `${action} applied` : (result.error ?? `${action} failed`);
    return response.ok;
  } catch {
    note = `${action} failed`;
    return false;
  } finally {
    if (status) render(status);
  }
}

function engineControls(run: RunStatus): HTMLElement {
  const state = run.engine.state;
  const button = (action: string, label: string) => {
    const node = el('button', '', label);
    node.addEventListener('click', () => void post(action, { target: run.id }));
    return node;
  };
  const buttons = state === 'paused' || state === 'draining'
    ? [button('resume', 'Resume')]
    : [button('pause', 'Pause'), button('drain', 'Drain')];
  return el('div', 'controls', '', buttons);
}

function activityOf(run: RunStatus): Activity {
  if (run.error || run.needsYou.length > 0) return 'attention';
  return run.engine.state === 'active' || run.engine.state === 'draining' ? 'active' : 'idle';
}

function hillProgress(run: RunStatus): HTMLElement {
  const total = run.goals.length;
  const landed = run.goals.filter(goal => goal.state === 'landed').length;
  return el('p', 'muted hill', `Hill progress: ${landed}/${total} goals landed (${total ? Math.round((landed / total) * 100) : 0}%)`);
}

function frictionSummary(run: RunStatus): HTMLElement[] {
  const { firstTry, firstTryKnown, failures } = run.stats;
  const lines: HTMLElement[] = [];
  if (firstTryKnown > 0) {
    lines.push(el('p', 'muted friction-summary', `First-try: ${firstTry}/${firstTryKnown} (${Math.round((firstTry / firstTryKnown) * 100)}%), rework: ${firstTryKnown - firstTry}`));
  }
  if (failures.length > 0) {
    lines.push(el('p', 'muted friction-summary', `Top friction: ${failures.slice(0, 3).map(item => `${item.category} (${item.count})`).join(', ')}`));
  }
  return lines.length ? [el('div', '', '', [el('h3', '', 'Friction & rework'), ...lines])] : [];
}

function phaseSummary(run: RunStatus): HTMLElement {
  const phases = run.stats.phaseDurations ?? [];
  const body = phases.length
    ? phases.map(item => el('p', 'muted phase-duration', `${item.phase}: n=${item.count}, avg ${formatMs(item.avgMs)}, max ${formatMs(item.maxMs)}, total ${formatMs(item.totalMs)}`))
    : [el('p', 'muted phase-duration', 'No phase timing data yet.')];
  return el('div', '', '', [el('h3', '', 'Phase durations'), ...body]);
}

function inferenceSummary(run: RunStatus): HTMLElement {
  const usage = run.stats.inferenceUsage;
  const body = usage && usage.calls > 0
    ? [
      el('p', 'muted inference-usage', `${usage.calls} recent call${usage.calls === 1 ? '' : 's'}, ${usage.fallbacks} fallback${usage.fallbacks === 1 ? '' : 's'}`),
      el('p', 'muted inference-usage', usage.tokensUnknown === 0
        ? `Tokens known for all ${usage.calls} calls: ${usage.inputTokens} in, ${usage.outputTokens} out`
        : `Tokens known for ${usage.tokensKnown} of ${usage.calls} calls; unknown for ${usage.tokensUnknown}. Totals so far (lower bound): ${usage.inputTokens} in, ${usage.outputTokens} out`),
      ...usage.recent.map(call => el('p', 'muted inference-call',
        `${call.provider}/${call.model}: ${formatMs(call.latencyMs)}, in ${call.inputTokens ?? 'unknown'}, cached ${call.cachedInputTokens ?? 'unknown'}, out ${call.outputTokens ?? 'unknown'}${call.fallback ? `, fallback from ${call.fallback.fromProvider}/${call.fallback.fromModel} (${call.fallback.reason})` : ''}`)),
    ]
    : [el('p', 'muted inference-usage', 'No inference usage recorded yet; token usage is unknown.')];
  return el('div', '', '', [el('h3', '', 'Inference usage'), ...body]);
}

function formatMs(value: number | null): string {
  if (value === null) return 'n/a';
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${value}ms`;
}

function filterBar(current: Status): HTMLElement {
  const options: Array<['all' | Activity, string]> = [['all', 'All'], ['active', 'Active'], ['attention', 'Needs attention'], ['idle', 'Idle']];
  return el('div', 'controls filters', '', options.map(([value, label]) => {
    const count = value === 'all' ? current.runs.length : current.runs.filter(run => activityOf(run) === value).length;
    const node = el('button', activityFilter === value ? 'primary' : '', `${label} (${count})`);
    node.setAttribute('data-filter', value);
    node.addEventListener('click', () => { activityFilter = value; render(current); });
    return node;
  }));
}

function runCard(run: RunStatus, time: number): HTMLElement {
  if (run.error) {
    return el('section', 'card', '', [
      el('div', 'head', '', [el('h2', '', run.name), pill('error')]),
      el('p', 'error-badge', run.error),
    ]);
  }
  return el('section', 'card', '', [
    el('div', 'head', '', [
      el('h2', '', run.name), pill(run.engine.state),
      ...(controls.has('pause') && token ? [engineControls(run)] : []),
    ]),
    hillProgress(run),
    ...frictionSummary(run),
    phaseSummary(run),
    inferenceSummary(run),
    el('div', '', '', [el('h3', '', 'Now & next'), nowAndNext(run)]),
    el('div', '', '', [el('h3', '', 'Recent ships'), ships(run, time)]),
    el('div', '', '', [el('h3', '', 'Velocity & friction'), friction(run)]),
    ...(run.notices.length ? [el('p', 'muted', run.notices.join(' · '))] : []),
    feed(run, time),
    el('details', '', '', [
      el('summary', '', `Goals (${run.goals.filter(goal => goal.state === 'landed').length}/${run.goals.length} landed)`),
      el('ul', '', '', run.goals.map(goalRow)),
    ]),
  ]);
}

function triageItem(item: NeedsYou, time: number): HTMLElement {
  const inspect = el('button', '', 'Inspect');
  inspect.addEventListener('click', () => void inspectGoal(item.target, item.goalId));
  return el('li', '', '', [
    pill(item.kind), el('span', 'id', `${item.target} / ${item.goalId}`), el('span', 'title', item.reason || item.title),
    el('span', 'muted', item.category), el('span', 'detail', ago(item.updatedAt, time)), inspect,
  ]);
}

function triageSection(current: Status): HTMLElement | undefined {
  const items = current.triage.items;
  if (items.length === 0) return undefined;
  const shown = showAllTriage ? items : items.slice(0, triageVisible);
  const hidden = items.length - triageVisible;
  const children: Node[] = [el('h2', '', `Needs you (${current.triage.needsYou})`), el('ul', 'triage', '', shown.map(item => triageItem(item, current.time)))];
  if (hidden > 0) {
    const toggle = el('button', '', showAllTriage ? 'Show fewer' : `Show ${hidden} more`);
    toggle.addEventListener('click', () => { showAllTriage = !showAllTriage; render(current); });
    children.push(toggle);
  }
  return el('section', '', '', children);
}

function phoneLink(): HTMLElement {
  const node = el('a', '', 'Phone view');
  node.setAttribute('href', '#/today');
  return node;
}

function summary(current: Status): HTMLElement {
  const stat = (value: string, label: string, alert = false) => el('div', `stat ${alert ? 'alert' : ''}`, '', [el('b', '', value), el('span', '', label)]);
  const { triage } = current;
  const fresh = freshness();
  shownFresh = fresh.state;
  const pulse = el('span', fresh.state === 'live' ? 'live' : fresh.state === 'polling' || fresh.state === 'connecting' ? 'polling' : 'stale', fresh.state === 'disconnected' ? 'not responding' : fresh.label.toLowerCase());
  pulse.id = 'pulse';
  return el('section', 'strip', '', [
    el('div', '', '', [el('h1', '', `Maxxing on ${current.host}`), el('p', 'muted', `${current.repo.branch} at ${current.repo.commit} · ${current.repo.subject}`), phoneLink()]),
    stat(`${triage.activeEngines}/${triage.engines}`, 'engines active'),
    stat(String(triage.landed), 'landed'),
    stat(percent(triage.firstTryRate), 'first try'),
    stat(String(triage.needsYou), 'needs you', triage.needsYou > 0),
    pulse,
  ]);
}

// The phone shell is a read-only view over the same live status, reached by hash so the operator page stays untouched.
type View = { scroll: number; focus: string; selected: string };
type Page = { title: string; parent: { label: string; href: string } | null; body: Node[] };
const views = new Map<string, View>();
const keyed = new Map<string, HTMLElement>();
let shownRoute = '';
let building = '';
const tabs = [['today', 'Today'], ['projects', 'Projects'], ['history', 'History']] as const;
const clip = (value: string, max = 160) => value.length > max ? `${value.slice(0, max - 1)}…` : value;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function viewOf(route: string): View {
  let view = views.get(route);
  if (!view) views.set(route, view = { scroll: 0, focus: '', selected: '' });
  return view;
}

function shellRoute(): string[] | undefined {
  const hash = typeof location === 'undefined' ? '' : String(location.hash ?? '');
  if (!hash.startsWith('#/')) return undefined;
  const parts = hash.slice(2).split('/').map(part => {
    try { return decodeURIComponent(part); } catch { return ''; }
  });
  const tab = tabs.find(([name]) => name === parts[0])?.[0] ?? 'today';
  if (tab === 'projects' && parts[0] === tab && parts[1]) {
    const detail = ['hills', 'goals', 'evidence'].includes(parts[2]) && parts[3] ? [parts[2], clip(parts[3], 200)] : [];
    return [tab, clip(parts[1], 200), ...detail];
  }
  if (tab === 'history' && parts[0] === tab && parts[1] === 'capability' && parts[2]) return [tab, 'capability', clip(parts[2], 300)];
  if (tab === 'history' && parts[0] === tab && parts[1] === 'learning') return [tab, 'learning'];
  if (tab === 'history' && parts[0] === tab && parts[1] === 'today') {
    const kind = ['self', 'projects', 'decisions'].includes(parts[2]) ? parts[2] : 'changes';
    return kind === 'self' && parts[3] ? [tab, 'today', kind, clip(parts[3], 200)] : [tab, 'today', kind];
  }
  return tab !== 'today' && parts[0] === tab && parts[1] ? [tab, clip(parts[1], 200)] : [tab];
}

function saveView(): void {
  if (!shownRoute) return;
  const view = viewOf(shownRoute);
  view.scroll = typeof window === 'undefined' ? 0 : Number(window.scrollY) || 0;
  view.focus = document.activeElement?.getAttribute?.('data-key') ?? '';
}

function link(key: string, href: string, children: Node[], select = true): HTMLElement {
  const node = el('a', 'tap', '', children);
  node.setAttribute('href', href);
  node.setAttribute('data-key', key);
  if (select && viewOf(building).selected === key) node.setAttribute('aria-current', 'true');
  if (select) node.addEventListener('click', () => { viewOf(shownRoute).selected = key; });
  keyed.set(key, node);
  return node;
}

function shellState(current: Status): { state: string; text: string } {
  const runs = current.runs;
  const goals = runs.flatMap(run => run.goals);
  if (connection === 'offline') return { state: 'stale', text: 'Not responding. This is the last update received, and it may be out of date.' };
  if (freshness().state === 'stale') return { state: 'stale', text: 'Updates have stopped arriving. This is the last confirmed data, and it may be out of date.' };
  if (runs.length === 0) return { state: 'empty', text: 'No projects are configured yet.' };
  if (current.triage.needsYou > 0 || runs.some(run => run.engine.state === 'blocked')) return { state: 'blocked', text: 'Waiting for your judgment.' };
  if (runs.some(run => run.engine.state === 'stale')) return { state: 'stale', text: 'An engine stopped without finishing its attempt.' };
  if (runs.some(run => run.engine.state === 'active' || run.engine.state === 'draining')) return { state: 'active', text: 'Work is in progress. Nothing needs you.' };
  if (goals.length > 0 && goals.every(goal => goal.state === 'landed')) return { state: 'completed', text: 'Every goal has landed.' };
  return { state: 'idle', text: 'No attempt is running. Nothing needs you.' };
}

function routeLine(landed: number, total: number): HTMLElement {
  const fill = el('i');
  fill.style.width = total > 0 ? `${Math.round(landed / total * 100)}%` : '0%';
  const rail = el('span', 'rail', '', [fill]);
  rail.setAttribute('aria-hidden', 'true');
  return el('p', 'route', '', [rail, el('span', '', total > 0 ? `${landed} of ${plural(total, 'goal')} landed` : 'No goals recorded')]);
}

const landedCount = (run: RunStatus) => run.goals.filter(goal => goal.state === 'landed').length;
const heading = (text: string) => el('h2', '', text);

type LearningResultName = 'supported' | 'refuted' | 'inconclusive';
const learningOf = (current: Status) => current.runs.flatMap(run => (run.learning?.items ?? []).map(item => ({ run, item })));

function zoneLabel(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const utc = `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  let zone = '';
  try { zone = typeof Intl === 'undefined' ? '' : String(Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''); } catch { zone = ''; }
  return zone ? `${clip(zone, 60)} (${utc})` : utc;
}

// The day runs from device-local midnight to the next local midnight, so a DST day may be 23 or 25 hours long.
function localDay(time: number) {
  const at = new Date(time);
  const start = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
  const end = new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1).getTime();
  const date = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
  return { start, end, label: `${date} ${zoneLabel(at)}` };
}

// Counts distinct (target, hypothesis id) pairs with a counted run completed in the displayed day, by completion time. Unknown sources make the count a lower bound.
function learningSummary(current: Status) {
  const day = localDay(current.time);
  const hypotheses = new Map<string, { target: string; hypothesisId: string; results: Set<LearningResultName>; runs: number }>();
  let complete = current.runs.length > 0;
  let known = 0;
  const gaps: string[] = [];
  for (const run of current.runs) {
    const learning = run.learning;
    if (!learning || (learning.state !== 'present' && learning.state !== 'empty')) {
      complete = false;
      gaps.push(`${clip(run.name, 40)}: experiment records are unavailable.`);
      continue;
    }
    known++;
    if (learning.truncated || learning.skipped > 0) {
      complete = false;
      gaps.push(`${clip(run.name, 40)}: some experiment records were skipped or truncated.`);
    }
    for (const item of learning.items) {
      const today = item.runs.filter(entry => entry.counted && entry.completedAt !== null && entry.completedAt >= day.start && entry.completedAt < day.end);
      if (today.length === 0) continue;
      hypotheses.set(`${run.id}\u0000${item.hypothesisId}`, {
        target: run.name, hypothesisId: item.hypothesisId, runs: today.length,
        results: new Set(today.map(entry => entry.result as LearningResultName)),
      });
    }
  }
  const outcomes = { supported: 0, refuted: 0, inconclusive: 0 };
  const conflicts: string[] = [];
  for (const entry of hypotheses.values()) {
    if (entry.results.size > 1) {
      outcomes.inconclusive++;
      conflicts.push(`${clip(entry.target, 40)} / ${clip(entry.hypothesisId, 60)}: ${entry.runs} runs disagree (${[...entry.results].sort().join(', ')}), so the result is inconclusive.`);
    } else outcomes[[...entry.results][0]]++;
  }
  return { day, count: hypotheses.size, known, complete, gaps, outcomes, conflicts };
}

function learningSummaryNodes(current: Status): Node[] {
  const summary = learningSummary(current);
  const value = summary.complete ? String(summary.count) : summary.known > 0 ? `At least ${summary.count}` : 'Unknown';
  return [
    heading('Hypotheses tested today'),
    el('p', 'state', '', [pill(summary.complete ? 'completed' : 'stale', value), el('span', '', `${summary.day.label}, local midnight to next midnight, by completion time.`)]),
    ...(summary.known > 0 ? [el('p', 'muted', `${summary.outcomes.supported} supported, ${summary.outcomes.refuted} refuted, ${summary.outcomes.inconclusive} inconclusive. Retries, checks and calls alone count nothing.`)] : []),
    ...summary.conflicts.slice(0, 3).map(line => el('p', 'muted', line)),
    ...(summary.complete ? [] : [el('p', 'muted', `Coverage is incomplete, so this is ${summary.known > 0 ? 'a lower bound' : 'unknown'}, not zero.`)]),
    ...summary.gaps.slice(0, 3).map(line => el('p', 'muted', line)),
    link('learning', '#/history/learning', [el('span', '', 'Open Learning in History')]),
  ];
}

type Day = { start: number; end: number };
const inDay = (time: number | null, window: Day) => time !== null && time >= window.start && time < window.end;

// A change is verified only when its own row is verified and landed; counts of attempts or activity prove nothing.
function dayWork(run: RunStatus, window: Day) {
  const rows = (run.evidence?.rows ?? []).filter(row => inDay(row.ts, window));
  return {
    verified: rows.filter(row => row.verification === 'verified' && row.landing === 'landed'),
    failed: rows.filter(row => row.verification === 'rejected'),
    attempted: rows.filter(row => row.attempted),
  };
}

// One plain-language judgment per project, from the most urgent evidence down. Unknown stays unknown and never implies work.
function judgment(run: RunStatus): { state: string; text: string } {
  if (run.error) return { state: 'error', text: 'Unavailable, so nothing can be judged. Status is unknown.' };
  const planning = run.planning;
  const kinds = new Set((planning?.readiness ?? []).map(item => item.kind));
  const held = planning?.readiness.find(item => item.kind === 'needs-human')?.count ?? null;
  if (run.needsYou.length > 0) return { state: 'blocked', text: `Decide on ${plural(run.needsYou.length, 'item')} that ${run.needsYou.length === 1 ? 'is' : 'are'} blocked on you.` };
  if (kinds.has('needs-human')) return { state: 'blocked', text: held ? `Admit or reject ${plural(held, 'held proposal')}; work is awaiting admission.` : 'Planning is waiting on a human decision.' };
  if (kinds.has('runnable')) return { state: 'active', text: 'Runnable work is queued. Nothing is needed from you.' };
  if (kinds.has('planning-active')) return { state: 'active', text: 'Planning is in progress. Check back later.' };
  if (kinds.has('dependency-blocked')) return { state: 'stale', text: 'Work is blocked on goals that have not landed. Nothing runs until they do.' };
  const gap = planning?.recommendation;
  if (gap && gap.kind !== 'none') return { state: 'blocked', text: `Direction gap: ${clip(gap.reason, 160)}.` };
  const unaimed = (planning?.items ?? []).filter(item => item.origin !== 'human' && item.direction.state === 'unknown').length;
  if (unaimed > 0) return { state: 'stale', text: `${plural(unaimed, 'proposal')} name no known hill, so direction is unknown. No gap is demonstrated.` };
  if (kinds.has('unknown') || !planning) return { state: 'unknown', text: 'Planning evidence is unavailable. Unknown, not idle.' };
  return { state: 'idle', text: 'Nothing is runnable and nothing needs you.' };
}

function selfImprovementNodes(runs: RunStatus[], window: Day): Node[] {
  const own = runs.filter(run => !run.error && run.identity === 'maxxing');
  const nodes: Node[] = [heading('Maxxing improving itself')];
  if (own.length === 0) return [...nodes, el('p', 'muted', 'Unknown: no project declares an explicit Maxxing identity, so self-improvement cannot be separated from other work.')];
  for (const run of own) {
    const work = dayWork(run, window);
    const items = run.planning?.items ?? [];
    const engine = items.filter(item => item.origin === 'engine');
    const human = items.filter(item => item.origin === 'human');
    const admitted = items.filter(item => item.disposition === 'admitted').length;
    nodes.push(
      el('p', 'row-text', '', [el('b', '', clip(run.name, 60)), el('span', '', judgment(run).text)]),
      el('p', 'muted', `Proposed by Maxxing itself: ${engine.length}. Directed by a human: ${human.length}. Origin unknown: ${items.length - engine.length - human.length}.`),
      ...engine.slice(0, 3).map(item => el('small', '', `${clip(item.id, 60)} · ${item.direction.state === 'advances' ? clip(item.direction.text, 160) : 'does not name a known hill'}`)),
      el('p', 'muted', `Admitted ${admitted}, attempted ${work.attempted.length}, verified and delivered ${work.verified.length} today.`),
      work.failed.length ? el('p', 'muted', `${plural(work.failed.length, 'change')} failed verification today and did not land.`) : el('small', '', 'No failed changes today.'),
      link(`self:${run.id}`, `#/history/today/self/${encodeURIComponent(run.id)}`, [el('span', '', `Open verified changes for ${clip(run.name, 40)}`)]),
    );
  }
  return nodes;
}

function briefingNodes(current: Status): Node[] {
  const window = localDay(current.time);
  const live = current.runs.filter(run => !run.error);
  const active = live.filter(run => run.engine.state === 'active' || run.engine.state === 'draining').length;
  const all = live.map(run => ({ run, work: dayWork(run, window) }));
  const verified = all.reduce((total, entry) => total + entry.work.verified.length, 0);
  const others = current.runs.filter(run => run.identity !== 'maxxing');
  const unknownIdentity = others.filter(run => run.identity !== 'other').length;
  const coverage = current.runs.length - live.length;
  return [
    heading('Today at a glance'),
    link('briefing:projects', '#/history/today/projects', [el('b', '', `${plural(current.runs.length, 'project')} managed, ${active} active`)]),
    link('briefing:changes', '#/history/today/changes', [
      el('b', '', coverage > 0 ? `At least ${plural(verified, 'verified change')}` : `${plural(verified, 'verified change')}`),
      el('small', '', coverage > 0 ? `${plural(coverage, 'project')} unavailable, so this is a lower bound, not the total.` : `${window.label}. Landed with passing verification.`),
    ]),
    link('briefing:decisions', '#/history/today/decisions', [el('b', '', `${plural(current.triage.needsYou, 'decision')} outstanding`)]),
    ...selfImprovementNodes(current.runs, window),
    heading('Other project work'),
    ...(others.length === 0 ? [el('p', 'muted', 'No other projects.')] : [el('ul', 'rows', '', others.slice(0, 20).map(run => {
      const work = run.error ? null : dayWork(run, window);
      const verdict = judgment(run);
      return el('li', '', '', [link(`other:${run.id}`, projectHref(run), [
        el('p', 'row-text', '', [pill(verdict.state), el('b', '', clip(run.name, 60))]),
        el('span', '', verdict.text),
        el('small', '', `${run.identity === 'other' ? 'Not Maxxing' : 'Identity unknown'} · ${work ? (work.verified.length === 0 && work.attempted.length === 0 && work.failed.length === 0 ? 'Quiet today' : `${work.verified.length} verified, ${work.failed.length} failed today`) : 'Today unknown'}`),
      ])]);
    }))]),
    ...(unknownIdentity > 0 ? [el('p', 'muted', `${plural(unknownIdentity, 'project')} could not be matched to Maxxing or to another project, so ${unknownIdentity === 1 ? 'it is' : 'they are'} reported as unknown.`)] : []),
  ];
}

function todayChangesPage(current: Status, kind: string, runId?: string): Page {
  const parent = { label: 'Today', href: '#/today' };
  const window = localDay(current.time);
  if (kind === 'projects') {
    return { title: 'Managed projects', parent, body: [
      current.runs.length
        ? el('ul', 'rows', '', current.runs.slice(0, 50).map(run => el('li', '', '', [link(`project:${run.id}`, projectHref(run), [
          el('b', '', clip(run.name, 80)), el('span', '', run.error ? 'Unavailable' : `Engine ${run.engine.state}`),
        ])])))
        : el('p', 'muted', 'No projects are configured yet.'),
    ] };
  }
  if (kind === 'decisions') {
    const items = current.triage.items.slice(0, triageVisible);
    return { title: 'Decisions outstanding', parent, body: [
      items.length
        ? el('ul', 'rows', '', items.map(item => el('li', '', '', [link(`need:${item.target}/${item.goalId}`, `#/projects/${encodeURIComponent(item.target)}`, [
          el('b', '', clip(item.goalId, 80)), el('span', '', clip(item.reason || item.title)), el('small', '', `${clip(item.target, 80)} · ${item.kind}`),
        ])])))
        : el('p', 'muted', 'Nothing is waiting on you.'),
    ] };
  }
  const selfOnly = kind === 'self';
  const rows = current.runs
    .filter(run => !run.error && (selfOnly ? run.identity === 'maxxing' && (runId === undefined || run.id === runId) : true))
    .flatMap(run => dayWork(run, window).verified.map(row => ({ run, row })));
  return { title: selfOnly ? 'Maxxing changes today' : 'Verified changes today', parent, body: [
    el('p', 'muted', `${window.label}. Each change landed and passed its own verification.`),
    rows.length
      ? el('ul', 'rows', '', rows.slice(0, 40).map(({ run, row }) => el('li', '', '', [link(`change:${run.id}:${row.id}`, projectHref(run, 'evidence', row.id), [
        el('b', '', clip(row.goalId, 80)), el('span', '', `${clip(run.name, 40)} · ${row.commit ? clip(row.commit, 12) : 'commit unknown'}`),
      ])])))
      : el('p', 'muted', 'No verified changes are recorded for this day.'),
  ] };
}

// The server keeps ambition.md verbatim, so a leading Markdown heading is dropped and paragraphs are shown as plain text.
function ambitionParagraphs(text: string | null): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  while (lines.length && (!lines[0].trim() || /^\s*#{1,6}(\s|$)/.test(lines[0]))) lines.shift();
  return lines.join('\n').split(/\n\s*\n/).map(part => part.replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean);
}

function ambitionBlock(run: RunStatus, owner: boolean): HTMLElement {
  const ambition = run.mission?.ambition;
  const paragraphs = ambitionParagraphs(ambition?.text ?? null);
  const identity = run.identity === 'maxxing' ? 'Maxxing' : run.identity === 'other' ? 'Not Maxxing' : 'Identity unknown';
  const label = owner ? `${clip(run.name, 60)} · ${identity}` : `Ambition · ${clip(run.name, 60)}`;
  const children: Node[] = [el('p', 'ambition-owner', label)];
  if (run.error) children.push(el('p', 'ambition-text', 'Ambition unknown: this project is unavailable.'));
  else if (paragraphs.length === 0) children.push(el('p', 'ambition-text', `Ambition unknown: ambition.md is ${ambition && ambition.state !== 'present' ? ambition.state : ambition ? 'empty' : 'not reported'}.`));
  else {
    children.push(el('p', 'ambition-text', paragraphs[0]));
    if (paragraphs.length > 1) children.push(el('details', 'ambition-more', '', [el('summary', '', 'Read the rest'), ...paragraphs.slice(1).map(part => el('p', '', part))]));
    if (ambition?.truncated) children.push(el('small', '', 'This text is truncated; the full ambition is in ambition.md.'));
  }
  children.push(link(`ambition:${run.id}`, projectHref(run), [el('span', '', 'Open project')]));
  return el('section', 'ambition-block', '', children);
}

function ambitionNodes(current: Status): Node[] {
  if (current.runs.length === 0) return [el('section', 'ambition-block', '', [el('p', 'ambition-owner', 'Ambition'), el('p', 'ambition-text', 'No projects are configured, so there is no ambition to show.')])];
  const owner = current.runs.length > 1;
  return current.runs.slice(0, 8).map(run => ambitionBlock(run, owner));
}

function todayPage(current: Status): Page {
  const { state, text } = shellState(current);
  const needs = current.triage.items.slice(0, triageVisible);
  const body: Node[] = [
    ...ambitionNodes(current),
    el('p', 'state', '', [pill(state), el('span', '', text)]),
    heading(`Needs you (${current.triage.needsYou})`),
    needs.length
      ? el('ul', 'rows', '', needs.map(item => el('li', '', '', [link(`need:${item.target}/${item.goalId}`, `#/projects/${encodeURIComponent(item.target)}`, [
        el('b', '', clip(item.goalId, 80)), el('span', '', clip(item.reason || item.title)), el('small', '', `${clip(item.target, 80)} · ${item.kind} · ${ago(item.updatedAt, current.time)}`),
      ])])))
      : el('p', 'muted', 'Nothing is waiting on you.'),
    heading('What moved'),
    current.landings.length
      ? el('ul', 'rows', '', current.landings.slice(0, 3).map(landing => el('li', '', '', [link(`moved:${landing.commit}`, `#/history/${encodeURIComponent(landing.commit)}`, [
        el('b', '', clip(landing.goal, 80)), el('span', '', clip(landing.subject)), el('small', '', `${landing.commit} · ${ago(landing.time, current.time)}`),
      ])])))
      : el('p', 'muted', 'Nothing has landed yet.'),
    el('p', 'muted', `${plural(current.triage.landed, 'goal')} landed across ${plural(current.runs.length, 'project')}.`),
    ...briefingNodes(current),
    ...learningSummaryNodes(current),
  ];
  return { title: 'Today', parent: null, body };
}

function projectsPage(current: Status): Page {
  const body: Node[] = current.runs.length === 0
    ? [el('p', 'muted', 'No projects are configured yet.')]
    : [el('p', 'muted', `${plural(current.runs.length, 'project')} configured, ${current.runs.filter(run => run.error).length} unavailable.`), el('ul', 'rows', '', current.runs.slice(0, 50).map(run => el('li', '', '', [link(`project:${run.id}`, `#/projects/${encodeURIComponent(run.id)}`, [
      el('b', '', clip(run.name, 80)),
      el('span', '', run.error ? 'Unavailable' : `Engine ${run.engine.state}`),
      ...(run.error ? [] : [routeLine(landedCount(run), run.goals.length)]),
    ])])))];
  return { title: 'Projects', parent: null, body };
}

function projectPage(current: Status, id: string): Page {
  const parent = { label: 'Projects', href: '#/projects' };
  const run = current.runs.find(candidate => candidate.id === id);
  if (!run) return { title: 'Project not found', parent, body: [el('p', 'muted', 'This project is not in the latest update.')] };
  if (run.error) return { title: clip(run.name, 80), parent, body: [el('p', 'state', '', [pill('error', 'unavailable'), el('span', '', clip(run.error))])] };
  const mission = missionOf(run);
  const active = run.engine.active && run.engine.state !== 'stale' ? run.engine.active : null;
  const hillTitle = (goal: MissionGoal | undefined) => goal?.hill.state === 'linked' ? mission.hills.find(hill => hill.id === goal.hill.id)?.title ?? null : null;
  const byId = new Map(mission.goals.map(goal => [goal.id, goal]));
  const candidates = run.goals
    .filter(item => item.state === 'ready' && item.id !== active?.goalId)
    .map(item => byId.get(item.id))
    .filter((goal): goal is MissionGoal => goal !== undefined && goal.state === 'ready');
  const nextNames = [...new Set(candidates.map(goal => hillTitle(goal) ?? 'unknown'))];
  const activeHill = active ? hillTitle(byId.get(active.goalId)) : null;
  const reasonOf = (goal: MissionGoal) => run.goals.find(item => item.id === goal.id)?.reason ?? 'Eligible: ready with no known blocker.';
  const next = candidates.length === 0 ? 'Next hill: none, no goal is eligible.'
    : nextNames.length === 1 && nextNames[0] !== 'unknown' ? `Next hill: ${clip(nextNames[0], 100)}, from ${plural(candidates.length, 'eligible goal')} in queue order.`
    : `Next hill: unknown or tied. ${plural(candidates.length, 'eligible goal')} point to ${clip(nextNames.join(', '), 200)}.`;
  const unassigned = mission.goals.filter(goal => goal.hill.state !== 'linked');
  const goalRow = (goal: MissionGoal, extra = '') => el('li', '', '', [link(`goal:${goal.id}`, projectHref(run, 'goals', goal.id), [
    el('p', 'row-text', '', [pill(goal.state), el('b', '', clip(goal.id, 80))]),
    el('span', '', clip(goal.title)),
    el('small', '', clip(extra || goal.expectedOutcome || 'No expected outcome is stated.')),
  ])]);
  const body: Node[] = [
    el('p', 'state', '', [pill(run.engine.state), el('span', '', active ? `Working on ${clip(active.goalId, 80)}, ${active.phase}.` : 'No attempt is running.')]),
    heading('Ambition'),
    el('p', 'ambition', mission.ambition.text ? clip(mission.ambition.text, 1200) : `The ambition is unknown: ambition.md is ${mission.ambition.state}.`),
    routeLine(landedCount(run), run.goals.length),
    heading('Route'),
    el('p', '', active ? (activeHill ? `Current hill: ${clip(activeHill, 100)}, from active work on ${clip(active.goalId, 80)}.` : `Current hill: unknown. Active work on ${clip(active.goalId, 80)} is not linked to a hill.`) : 'Current hill: none, no work is underway.'),
    el('p', '', next),
    ...(candidates.length > 1 ? [el('p', 'muted', 'Queue order is not a commitment.')] : []),
    ...(candidates.length ? [el('ul', 'rows', '', candidates.slice(0, 5).map(goal => goalRow(goal, reasonOf(goal))))] : []),
    heading(`Hills (${mission.hills.length})`),
    mission.hills.length
      ? el('ul', 'rows', '', mission.hills.map(hill => {
        const linked = mission.goals.filter(goal => goal.hill.id === hill.id);
        return el('li', '', '', [link(`hill:${hill.id}`, projectHref(run, 'hills', hill.id), [
          el('b', '', clip(hill.title, 100)),
          el('span', '', hill.completed ? 'Marked complete in hills.md' : 'Not marked complete'),
          el('small', '', `${linked.filter(goal => goal.state === 'landed').length} of ${plural(linked.length, 'goal')} landed`),
        ])]);
      }))
      : el('p', 'muted', 'No hills are defined for this project.'),
    heading(`Unassigned work (${unassigned.length})`),
    unassigned.length ? el('ul', 'rows', '', unassigned.slice(0, 40).map(goal => goalRow(goal))) : el('p', 'muted', 'Every goal is assigned to a hill.'),
    ...(mission.goals.length === 0 ? [
      heading('Goals'),
      el('ul', 'rows', '', run.goals.slice(0, 40).map(goal => el('li', '', '', [
        el('p', 'row-text', '', [pill(goal.state), el('b', '', clip(goal.id, 80))]),
        el('span', '', clip(goal.title)),
        ...(goal.reason ? [el('small', '', clip(goal.reason))] : []),
      ]))),
    ] : []),
    ...mission.unknowns.slice(0, 5).map(line => el('p', 'muted', clip(line))),
  ];
  return { title: clip(run.name, 80), parent, body };
}

const emptyMissionView = { targetId: '', observedAt: 0, ambition: { state: 'unknown', text: null, truncated: false }, hills: [], goals: [], sources: [], unknowns: ['Mission evidence is unavailable for this project.'] } as Mission;
const missionOf = (run: RunStatus): Mission => run.mission ?? emptyMissionView;
const projectHref = (run: RunStatus, ...rest: string[]) => `#/projects/${[run.id, ...rest].map(encodeURIComponent).join('/')}`;
const day = (time: number | null) => time === null ? 'date unknown' : new Date(time).toISOString().slice(0, 10);

function missingDetail(current: Status, id: string, what: string): Page {
  const exists = current.runs.some(run => run.id === id);
  return { title: `${what} not found`, parent: exists ? { label: 'Project', href: `#/projects/${encodeURIComponent(id)}` } : { label: 'Projects', href: '#/projects' },
    body: [el('p', 'muted', `This ${what.toLowerCase()} is not in the latest update.`)] };
}

function hillPage(current: Status, id: string, hillId: string): Page {
  const run = current.runs.find(candidate => candidate.id === id);
  const mission = run ? missionOf(run) : undefined;
  const hill = mission?.hills.find(candidate => candidate.id === hillId);
  if (!run || !mission || !hill) return missingDetail(current, id, 'Hill');
  const linked = mission.goals.filter(goal => goal.hill.id === hill.id);
  const landed = linked.filter(goal => goal.state === 'landed').length;
  const verdict = hill.completed ? 'Marked complete in hills.md.'
    : linked.length > 0 && landed === linked.length ? `All ${plural(linked.length, 'linked goal')} landed, but that does not complete the hill${hill.acceptance ? '; check the acceptance.' : ' and no acceptance is stated.'}`
    : 'Not marked complete.';
  return { title: clip(hill.title, 80), parent: { label: clip(run.name, 40), href: `#/projects/${encodeURIComponent(run.id)}` }, body: [
    el('p', 'state', '', [pill(hill.completed ? 'completed' : 'idle', hill.completed ? 'complete' : 'open'), el('span', '', verdict)]),
    heading('Purpose'),
    el('p', '', hill.purpose ? clip(hill.purpose, 400) : 'No purpose is stated.'),
    heading('Acceptance'),
    el('p', '', hill.acceptance ? clip(hill.acceptance, 400) : 'No acceptance is stated.'),
    heading('Progress'),
    routeLine(landed, linked.length),
    heading(`Linked goals (${linked.length})`),
    linked.length
      ? el('ul', 'rows', '', linked.slice(0, 40).map(goal => el('li', '', '', [link(`goal:${goal.id}`, projectHref(run, 'goals', goal.id), [
        el('p', 'row-text', '', [pill(goal.state), el('b', '', clip(goal.id, 80))]),
        el('span', '', clip(goal.title)),
        el('small', '', clip(goal.expectedOutcome ?? 'No expected outcome is stated.')),
      ])])))
      : el('p', 'muted', 'No goals are linked to this hill.'),
  ] };
}

function goalPage(current: Status, id: string, goalId: string): Page {
  const run = current.runs.find(candidate => candidate.id === id);
  const goal = run ? missionOf(run).goals.find(candidate => candidate.id === goalId) : undefined;
  if (!run || !goal) return missingDetail(current, id, 'Goal');
  const rows = (run.evidence?.rows ?? []).filter(row => row.goalId === goal.id);
  return { title: clip(goal.id, 80), parent: { label: clip(run.name, 40), href: `#/projects/${encodeURIComponent(run.id)}` }, body: [
    el('p', 'state', '', [pill(goal.state), el('span', '', clip(goal.title))]),
    heading('Outcome'),
    el('p', '', clip(goal.expectedOutcome ?? 'No expected outcome is stated.', 300)),
    el('p', 'muted', goal.hill.state === 'linked' ? `Hill: ${clip(goal.hill.label ?? '', 100)}` : 'Not assigned to a known hill.'),
    heading(`Evidence (${rows.length})`),
    rows.length
      ? el('ul', 'rows', '', rows.slice(0, 20).map(row => el('li', '', '', [link(`evidence:${row.id}`, projectHref(run, 'evidence', row.id), [
        el('b', '', clip(row.attemptId ?? row.id, 80)),
        el('span', '', `${row.verification}, ${row.landing}`),
        el('small', '', day(row.ts)),
      ])])))
      : el('p', 'muted', 'No evidence is recorded for this goal. That is unknown, not zero.'),
  ] };
}

function evidencePage(current: Status, id: string, rowId: string): Page {
  const run = current.runs.find(candidate => candidate.id === id);
  const row = run?.evidence?.rows.find(candidate => candidate.id === rowId);
  if (!run || !row) return missingDetail(current, id, 'Evidence');
  const goal = missionOf(run).goals.find(candidate => candidate.id === row.goalId);
  return { title: clip(row.attemptId ?? row.id, 80), parent: goal ? { label: clip(goal.id, 40), href: projectHref(run, 'goals', goal.id) } : { label: clip(run.name, 40), href: projectHref(run) }, body: [
    el('p', '', `Goal ${clip(row.goalId, 80)} · ${day(row.ts)}`),
    el('p', 'muted', `Verification ${row.verification}; landing ${row.landing}${row.commit ? `; commit ${clip(row.commit, 12)}` : ''}.`),
    el('ul', 'rows', '', row.records.slice(0, 20).map(record => el('li', '', '', [
      el('b', '', `${record.kind} ${record.result}`), el('small', '', `${clip(record.id, 80)} · ${day(record.ts)}`),
    ]))),
    ...row.gaps.slice(0, 5).map(gap => el('p', 'muted', clip(gap))),
  ] };
}

let capabilityQuery = '';
const stateLabels: Record<string, string> = {
  verified: 'Currently verified', 'retained-unproven': 'Retained, no current proof', 'rolled-back': 'Rolled back', unknown: 'Unknown',
};
const capabilitiesOf = (current: Status) => current.runs.flatMap(run => (run.capabilities ?? []).map(capability => ({ run, capability })));

// Only names and aliases are searched, so similar titles are never treated as the same capability.
function capabilityMatches(current: Status, query: string) {
  const needle = query.trim().toLowerCase().replace(/\s+/g, ' ');
  return capabilitiesOf(current).filter(({ capability }) => needle === ''
    || [capability.name, ...capability.aliases].some(candidate => candidate.toLowerCase().includes(needle)));
}

function capabilityRow({ run, capability }: ReturnType<typeof capabilitiesOf>[number]): HTMLElement {
  return el('li', '', '', [link(`capability:${capability.key}`, `#/history/capability/${encodeURIComponent(capability.key)}`, [
    el('p', 'row-text', '', [pill(capability.state, stateLabels[capability.state] ?? capability.state), el('b', '', clip(capability.name, 80))]),
    el('span', '', capability.named ? 'Named capability' : 'Goal title (no capability name declared)'),
    el('small', '', `${clip(run.name, 40)} · ${capability.everDelivered ? 'Ever delivered' : 'No delivery recorded'}`),
  ])]);
}

function historyPage(current: Status): Page {
  const input = el('input', 'search');
  input.setAttribute('type', 'search');
  input.setAttribute('data-key', 'search');
  input.setAttribute('aria-label', 'Search capability names and aliases');
  input.setAttribute('placeholder', 'Search capability names and aliases');
  (input as HTMLInputElement).value = capabilityQuery;
  keyed.set('search', input);
  input.addEventListener('input', () => {
    capabilityQuery = clip((input as HTMLInputElement).value, 80);
    if (status) renderShell(status, ['history']);
  });
  const matches = capabilityMatches(current, capabilityQuery);
  const incomplete = current.runs.some(run => run.error !== null || run.evidence?.truncated || (run.evidence?.unknowns.length ?? 0) > 0);
  const results: Node[] = matches.length > 0
    ? [el('ul', 'rows', '', matches.slice(0, 40).map(capabilityRow))]
    : [el('p', 'muted', capabilityQuery.trim() === '' ? 'No capabilities are recorded.' : 'No capability name or alias matches.'),
      ...(incomplete ? [el('p', 'muted', 'History is incomplete for some projects, so no match is not proof that a capability was never delivered.')] : [])];
  const landings: Node[] = current.landings.length === 0
    ? [el('p', 'muted', 'Nothing has landed yet.')]
    : [el('ul', 'rows', '', current.landings.slice(0, 30).map(landing => el('li', '', '', [link(`landing:${landing.commit}`, `#/history/${encodeURIComponent(landing.commit)}`, [
      el('b', '', clip(landing.goal, 80)), el('span', '', clip(landing.subject)), el('small', '', `${landing.commit} · ${ago(landing.time, current.time)}`),
    ])])))];
  return { title: 'History', parent: null, body: [
    input, link('learning', '#/history/learning', [el('b', '', 'Learning'), el('span', '', 'Hypotheses, experiments and the decisions they led to')]),
    heading(`Capabilities (${matches.length})`), ...results, heading('Recent landings'), ...landings,
  ] };
}

const stageLabels: Record<string, string> = {
  tested: 'Tested outcome', proposed: 'Proposed study, not run', unfinished: 'Unfinished experiment', unconfirmed: 'Completed, not confirmed',
};
const resultLabels: Record<string, string> = { supported: 'Supported', refuted: 'Refuted (negative result)', inconclusive: 'Inconclusive' };

function learningPage(current: Status): Page {
  const parent = { label: 'History', href: '#/history' };
  const items = learningOf(current).sort((a, b) => (b.item.completedAt ?? 0) - (a.item.completedAt ?? 0));
  const unknown = current.runs.filter(run => !run.learning || (run.learning.state !== 'present' && run.learning.state !== 'empty'));
  const partial = current.runs.some(run => run.learning && (run.learning.truncated || run.learning.skipped > 0));
  const card = ({ run, item }: ReturnType<typeof learningOf>[number]): HTMLElement => {
    const field = (label: string, value: string | null) => el('p', 'muted', `${label}: ${value === null || value === '' ? 'not recorded' : clip(value, 300)}`);
    const goal = item.goalId === null ? el('p', 'muted', 'Goal: not known')
      : link(`learning-goal:${run.id}:${item.hypothesisId}`, projectHref(run, 'goals', item.goalId), [el('span', '', `Goal ${clip(item.goalId, 80)}`)]);
    return el('li', '', '', [
      el('p', 'row-text', '', [pill(item.stage === 'tested' ? 'completed' : 'stale', stageLabels[item.stage] ?? item.stage), el('b', '', clip(item.hypothesisId, 80))]),
      field('Hypothesis', item.hypothesis),
      field('Baseline', item.baseline),
      field('Experiment', item.experiment),
      el('p', 'muted', `Observations: ${item.observations.length ? item.observations.map(line => clip(line, 200)).join('; ') : 'not recorded'}`),
      field('Result', item.result ? (resultLabels[item.result] ?? item.result) : 'no tested result yet'),
      ...(item.conflict ? [el('p', 'muted', item.conflict)] : []),
      el('p', 'muted', `Supporting records: ${item.supporting.length ? item.supporting.map(id => clip(id, 80)).join(', ') : 'none recorded'}`),
      field('Decision', item.decision),
      el('small', '', `${clip(run.name, 40)} · ${item.completedAt === null ? 'not completed' : `completed ${day(item.completedAt)}`}`),
      link(`learning-project:${run.id}:${item.hypothesisId}`, projectHref(run), [el('span', '', `Project ${clip(run.name, 60)}`)]),
      goal,
      ...item.gaps.slice(0, 3).map(gap => el('small', '', clip(gap))),
    ]);
  };
  return { title: 'Learning', parent, body: [
    el('p', 'muted', 'Only completed experiments with a result, a completion time and supporting records are tested outcomes. Proposed and unfinished studies are shown separately.'),
    ...(unknown.length || partial ? [el('p', 'muted', 'Some experiment records are missing or partial, so this list may be incomplete. That is unknown, not none.')] : []),
    heading(`Hypotheses (${items.length})`),
    items.length ? el('ul', 'rows', '', items.slice(0, 40).map(card)) : el('p', 'muted', 'No hypotheses are recorded.'),
  ] };
}

const roleLabels: Record<string, string> = {
  'current-proof': 'Current landing with matching verification', 'current-landing': 'Current landing without verification',
  'stale-proof': 'Verification for an older or reversed landing', 'rolled-back': 'Landing that was rolled back',
};

function capabilityPage(current: Status, key: string): Page {
  const parent = { label: 'History', href: '#/history' };
  const found = capabilitiesOf(current).find(({ capability }) => capability.key === key);
  if (!found) return { title: 'Capability not found', parent, body: [el('p', 'muted', 'This capability is not in the latest update.')] };
  const { run, capability } = found;
  return { title: clip(capability.name, 80), parent, body: [
    el('p', 'state', '', [pill(capability.state, stateLabels[capability.state] ?? capability.state), el('span', '', clip(capability.reason, 200))]),
    el('p', 'muted', `Ever delivered: ${capability.everDelivered ? 'yes' : 'no record'}. Present-day proof is a separate claim.`),
    el('p', 'muted', capability.named ? `Named capability in ${clip(run.name, 40)}.` : `Goal title shown as a fallback in ${clip(run.name, 40)}; no capability name is declared.`),
    ...(capability.aliases.length ? [el('p', 'muted', `Also known as: ${capability.aliases.map(alias => clip(alias, 40)).join(', ')}`)] : []),
    heading(`Goals (${capability.goals.length})`),
    el('ul', 'rows', '', capability.goals.slice(0, 10).map(goal => el('li', '', '', [link(`goal:${goal.id}`, projectHref(run, 'goals', goal.id), [
      el('b', '', clip(goal.id, 80)), el('span', '', clip(goal.title || 'Title unknown')),
    ])]))),
    heading(`Supporting rows (${capability.support.length})`),
    capability.support.length
      ? el('ul', 'rows', '', capability.support.slice(0, 12).map(item => el('li', '', '', [link(`support:${item.rowId}:${item.role}`, projectHref(run, 'evidence', item.rowId), [
        el('b', '', roleLabels[item.role] ?? item.role),
        el('span', '', `${item.commit ? `Commit ${clip(item.commit, 12)}` : 'Commit unknown'} · ${day(item.ts)}`),
        ...(item.reversal ? [el('small', '', `Reversed by ${clip(item.reversal, 12)}`)] : []),
      ])])))
      : el('p', 'muted', 'No supporting rows are recorded. That is unknown, not absent.'),
    ...capability.gaps.slice(0, 4).map(gap => el('p', 'muted', clip(gap))),
  ] };
}

function historyEntry(current: Status, commit: string): Page {
  const parent = { label: 'History', href: '#/history' };
  const landing = current.landings.find(candidate => candidate.commit === commit);
  if (!landing) return { title: 'Landing not found', parent, body: [el('p', 'muted', 'This landing is not in the latest update.')] };
  const retry = landing.firstTry === true ? 'Landed on the first try.' : landing.firstTry === false ? 'Landed after a retry.' : 'First-try status is unknown.';
  return { title: clip(landing.goal, 80), parent, body: [
    el('p', '', clip(landing.subject)),
    el('p', 'muted', `Commit ${landing.commit} · ${ago(landing.time, current.time)}`),
    el('p', 'muted', retry),
  ] };
}

function renderShell(current: Status, route: string[]): void {
  saveView();
  building = route.join('/');
  keyed.clear();
  const [tab, id] = route;
  const page = tab === 'projects' ? (id ? (route[2] === 'hills' ? hillPage(current, id, route[3]) : route[2] === 'goals' ? goalPage(current, id, route[3])
    : route[2] === 'evidence' ? evidencePage(current, id, route[3]) : projectPage(current, id)) : projectsPage(current))
    : tab === 'history' ? (id === 'learning' ? learningPage(current) : id === 'today' ? todayChangesPage(current, route[2], route[3]) : id === 'capability' && route[2] ? capabilityPage(current, route[2]) : id ? historyEntry(current, id) : historyPage(current)) : todayPage(current);
  const title = el('h1', '', page.title);
  title.setAttribute('tabindex', '-1');
  title.setAttribute('data-key', 'title');
  keyed.set('title', title);
  const nav = el('nav', '', '', tabs.map(([name, label]) => {
    const item = link(`tab:${name}`, `#/${name}`, [el('span', '', label)], false);
    if (name === tab) item.setAttribute('aria-current', 'page');
    return item;
  }));
  nav.setAttribute('aria-label', 'Primary');
  main.className = 'phone';
  main.replaceChildren(
    el('header', '', '', [
      page.parent ? link('parent', page.parent.href, [el('span', '', `‹ ${page.parent.label}`)], false) : el('p', 'eyebrow', `Maxxing · ${clip(current.host, 60)}`),
      title,
    ]),
    freshLine(),
    ...page.body,
    nav,
  );
  const view = viewOf(building);
  keyed.get(view.focus || (building === shownRoute ? '' : 'title'))?.focus({ preventScroll: true });
  if (typeof window !== 'undefined' && window.scrollTo) window.scrollTo(0, view.scroll);
  shownRoute = building;
}

function render(current: Status): void {
  status = current;
  freshNode = undefined;
  const route = shellRoute();
  if (route) return renderShell(current, route);
  shownRoute = '';
  main.className = '';
  const visible = current.runs.filter(run => activityFilter === 'all' || activityOf(run) === activityFilter);
  const cards = current.runs.length
    ? (visible.length ? visible.map(run => runCard(run, current.time)) : [el('p', 'muted', 'No projects match this filter.')])
    : [el('p', 'muted', 'No targets configured. Start the dashboard with --target BARE_REPO STATE MANIFEST.')];
  main.replaceChildren(
    summary(current),
    ...(note ? [el('p', 'muted', note)] : []),
    ...[triageSection(current)].filter((node): node is HTMLElement => node !== undefined),
    ...(current.runs.length ? [filterBar(current)] : []),
    el('div', 'cards', '', cards),
    el('section', '', '', [
      el('h2', '', 'Recent landings'),
      el('ul', '', '', current.landings.map(landing => el('li', '', '', [
        el('code', '', landing.commit), el('span', 'id', landing.goal), el('span', 'detail', ago(landing.time, current.time)),
      ]))),
    ]),
  );
  tick();
}

function closeDrawer(): void {
  inspecting = undefined;
  drawer.setAttribute('hidden', '');
  drawer.replaceChildren();
}

function drawerBody(detail: Detail): Node[] {
  const { target, goal } = detail;
  const feedback = Object.assign(el('textarea'), { rows: 3, placeholder: 'Feedback or guidance (required to reject)', maxLength: 1000 }) as HTMLTextAreaElement;
  const act = (action: string, extra: Record<string, unknown> = {}) => {
    const node = el('button', action === 'approve' ? 'primary' : action === 'reject' || action === 'dismiss' ? 'danger' : '', action[0].toUpperCase() + action.slice(1));
    node.addEventListener('click', async () => {
      const text = feedback.value.trim();
      const body = { target, goal, ...extra, ...(action === 'retry' ? { guidance: text } : { feedback: text }) };
      if (await post(action, body)) closeDrawer();
    });
    return node;
  };
  const escalation = detail.escalation;
  return [
    el('div', 'row', '', [el('h2', '', goal), pill(detail.state)]),
    el('p', 'muted', `${target} · ${detail.title}`),
    ...(detail.reason ? [el('p', '', detail.reason)] : []),
    ...(escalation ? [
      el('h3', '', 'Escalation'),
      el('p', '', `${escalation.category}: ${escalation.reason}`),
      ...(escalation.attempts.length ? [el('table', '', '', [
        el('tr', '', '', ['#', 'Strategy', 'Outcome', 'Category'].map(name => el('th', '', name))),
        ...escalation.attempts.map(attempt => el('tr', '', '', [
          String(attempt.attemptNumber), attempt.strategy, attempt.outcome, attempt.category,
        ].map(value => el('td', '', value)))),
      ])] : []),
      ...(escalation.suggestedActions.length ? [el('ul', '', '', escalation.suggestedActions.map(item => el('li', '', item)))] : []),
    ] : []),
    ...(detail.approval ? [el('h3', '', 'Pending approval'), el('p', 'mono', `attempt ${detail.approval.attemptId} · commit ${detail.approval.commit}`)] : []),
    el('h3', '', 'Recent events'),
    el('ul', '', '', detail.events.map(event => el('li', '', '', [
      el('span', 'detail', ago(event.ts, now())), el('span', 'id', event.kind), el('span', 'reason', event.summary),
    ]))),
    ...(controls.has('task') && token ? [
      el('h3', '', 'Actions'), feedback,
      el('div', 'row', '', [
        ...(detail.approval ? [
          act('approve', { expectedAttemptId: detail.approval.attemptId, expectedCommit: detail.approval.commit }),
          act('reject', { expectedAttemptId: detail.approval.attemptId, expectedCommit: detail.approval.commit }),
        ] : []),
        act('retry'), act('dismiss'),
      ]),
    ] : []),
  ];
}

async function inspectGoal(target: string, goal: string): Promise<void> {
  inspecting = { target, goal };
  const close = el('button', '', 'Close');
  close.addEventListener('click', closeDrawer);
  drawer.removeAttribute('hidden');
  drawer.replaceChildren(close, el('p', 'muted', 'Loading…'));
  try {
    const url = new URL('api/detail', import.meta.url);
    url.searchParams.set('target', target);
    url.searchParams.set('goal', goal);
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(String(response.status));
    const detail = await response.json() as Detail;
    if (inspecting?.target === target && inspecting.goal === goal) drawer.replaceChildren(close, ...drawerBody(detail));
  } catch {
    drawer.replaceChildren(close, el('p', 'muted', 'Details are not available.'));
  }
}

// A restarted server may serve a newer page and unrelated history, so forget the old session and reload instead of mixing them.
function adoptServer(id: string | undefined): boolean {
  if (!id) return true;
  if (serverId && id !== serverId) {
    status = undefined;
    heardAt = 0;
    confirmedAt = 0;
    clockOffset = 0;
    serverId = id;
    location.reload();
    return false;
  }
  serverId = id;
  return true;
}

function accept(next: Status & { serverId?: string }): void {
  const changed = !!next.serverId && !!serverId && next.serverId !== serverId;
  adoptServer(next.serverId);
  // A snapshot older than the one shown is a late reply: it proves the server answered, not that the data is current.
  if (!changed && status && next.time < status.time) {
    heardAt = Date.now();
    if (freshNode) checkFreshness();
    return;
  }
  confirm(next.time, next.time);
  render(next);
}

if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('hashchange', () => { if (status) render(status); });
}

let timer: ReturnType<typeof setInterval> | undefined;

async function poll(): Promise<void> {
  if (document.hidden) return;
  try {
    // Resolve beside this script so the page also works under a proxy path.
    const response = await fetch(new URL('status.json', import.meta.url), { cache: 'no-store' });
    if (!response.ok) throw new Error(String(response.status));
    const next = await response.json() as Status;
    if (connection !== 'live') connection = 'polling';
    accept(next);
  } catch {
    connection = 'offline';
    if (status) render(status);
  }
}

function startPolling(): void {
  if (timer === undefined) {
    timer = setInterval(() => void poll(), pollMs);
    void poll();
  }
}

function stopPolling(): void {
  clearInterval(timer);
  timer = undefined;
}

function connect(): void {
  if (typeof EventSource === 'undefined') {
    startPolling();
    return;
  }
  const source = new EventSource(new URL('events', import.meta.url));
  source.addEventListener('hello', event => {
    const id = (JSON.parse((event as MessageEvent).data) as { serverId: string }).serverId;
    adoptServer(id);
    connection = 'live';
    stopPolling();
  });
  source.addEventListener('beat', event => {
    const beat = JSON.parse((event as MessageEvent).data) as { serverId?: string; sent: number; time: number };
    if (!adoptServer(beat.serverId) || !status) return;
    connection = 'live';
    confirm(Number(beat.sent) || Date.now(), Number(beat.time) || 0);
    checkFreshness();
  });
  source.addEventListener('snapshot', event => {
    connection = 'live';
    accept(JSON.parse((event as MessageEvent).data) as Status);
  });
  // The browser reconnects by itself; polling covers the gap.
  source.addEventListener('error', () => {
    connection = 'polling';
    if (status) render(status);
    startPolling();
  });
}

setInterval(() => { tick(); checkFreshness(); }, 1000);
document.addEventListener('keydown', event => { if (event.key === 'Escape') closeDrawer(); });
// A phone may sleep for hours: on resume, judge the age of what is shown and refresh once.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  const polling = timer !== undefined;
  checkFreshness();
  if (polling && timer !== undefined) void poll();
});
connect();
