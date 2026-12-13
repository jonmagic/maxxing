import type { Detail, EngineEvent, GoalStatus, Landing, NeedsYou, RunStatus, Status } from './status.ts';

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
  const label = connection === 'live' ? 'live' : connection === 'polling' ? 'polling' : connection === 'offline' ? 'not responding' : 'connecting';
  const pulse = el('span', connection === 'live' ? 'live' : connection === 'offline' ? 'stale' : 'polling', label);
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

function todayPage(current: Status): Page {
  const { state, text } = shellState(current);
  const needs = current.triage.items.slice(0, triageVisible);
  const body: Node[] = [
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
  ];
  return { title: 'Today', parent: null, body };
}

function projectsPage(current: Status): Page {
  const body: Node[] = current.runs.length === 0
    ? [el('p', 'muted', 'No projects are configured yet.')]
    : [el('ul', 'rows', '', current.runs.slice(0, 50).map(run => el('li', '', '', [link(`project:${run.id}`, `#/projects/${encodeURIComponent(run.id)}`, [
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
  const active = run.engine.active && run.engine.state !== 'stale' ? run.engine.active : null;
  const body: Node[] = [
    el('p', 'state', '', [pill(run.engine.state), el('span', '', active ? `Working on ${clip(active.goalId, 80)}, ${active.phase}.` : 'No attempt is running.')]),
    routeLine(landedCount(run), run.goals.length),
    heading('Goals'),
    el('ul', 'rows', '', run.goals.slice(0, 40).map(goal => el('li', '', '', [
      el('p', 'row-text', '', [pill(goal.state), el('b', '', clip(goal.id, 80))]),
      el('span', '', clip(goal.title)),
      ...(goal.reason ? [el('small', '', clip(goal.reason))] : []),
    ]))),
    ...(run.goals.length > 40 ? [el('p', 'muted', `${run.goals.length - 40} more goals are not shown.`)] : []),
  ];
  return { title: clip(run.name, 80), parent, body };
}

function historyPage(current: Status): Page {
  const body: Node[] = current.landings.length === 0
    ? [el('p', 'muted', 'Nothing has landed yet.')]
    : [el('ul', 'rows', '', current.landings.slice(0, 30).map(landing => el('li', '', '', [link(`landing:${landing.commit}`, `#/history/${encodeURIComponent(landing.commit)}`, [
      el('b', '', clip(landing.goal, 80)), el('span', '', clip(landing.subject)), el('small', '', `${landing.commit} · ${ago(landing.time, current.time)}`),
    ])])))];
  return { title: 'History', parent: null, body };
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
  const page = tab === 'projects' ? (id ? projectPage(current, id) : projectsPage(current))
    : tab === 'history' ? (id ? historyEntry(current, id) : historyPage(current)) : todayPage(current);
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
    ...(connection === 'offline' && tab !== 'today' ? [el('p', 'banner', 'Not responding. Showing the last update received.')] : []),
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
  clockOffset = current.time - Date.now();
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

function accept(next: Status & { serverId?: string }): void {
  // A restarted server may serve a newer page, so reload instead of mixing versions.
  if (next.serverId && serverId && next.serverId !== serverId) {
    location.reload();
    return;
  }
  if (next.serverId) serverId = next.serverId;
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
    accept(await response.json() as Status);
    if (connection !== 'live') connection = 'polling';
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
    if (serverId && id !== serverId) location.reload();
    serverId = id;
    connection = 'live';
    stopPolling();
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

setInterval(tick, 1000);
document.addEventListener('keydown', event => { if (event.key === 'Escape') closeDrawer(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && timer !== undefined) void poll(); });
connect();
