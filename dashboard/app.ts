import type { GoalStatus, Landing, LaneStatus, Status } from './status.ts';

const refreshMs = 2000;
const main = document.querySelector('main')!;
const pulse = document.querySelector('#pulse')!;

function el(tag: string, className = '', text = '', children: Node[] = []): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  node.append(...children);
  return node;
}

function ago(time: number | null, now: number): string {
  if (time === null) return 'never';
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  if (seconds < 90) return `${seconds}s ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 129600) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

function goalRow(goal: GoalStatus): HTMLElement {
  const detail = goal.commit ?? (goal.rounds > 0 ? `round ${goal.rounds}` : '');
  return el('li', `goal ${goal.state}`, '', [
    el('span', 'badge', goal.state),
    el('span', 'id', goal.id),
    el('span', 'title', goal.title),
    el('span', 'detail', detail),
  ]);
}

function laneCard(lane: LaneStatus, now: number): HTMLElement {
  const landed = lane.goals.filter(goal => goal.state === 'landed').length;
  const facts = [
    `${lane.runner} runner`, `builder ${lane.builder}`, `${landed}/${lane.goals.length} goals landed`,
    `${lane.calls}/${lane.maxCalls} provider calls`, `up to ${lane.maxRounds} rounds per goal`, `last activity ${ago(lane.updated, now)}`,
  ];
  return el('section', `lane ${lane.running ? 'running' : 'idle'}`, '', [
    el('header', '', '', [
      el('h2', '', `${lane.language} lane`),
      el('span', 'badge', lane.running ? 'running' : 'idle'),
      el('span', 'name', lane.name),
    ]),
    el('p', 'facts', facts.join(' · ')),
    el('ul', 'goals', '', lane.goals.map(goalRow)),
    el('pre', 'log', lane.log.join('\n') || 'No driver output yet.'),
  ]);
}

function landingRow(landing: Landing, now: number): HTMLElement {
  return el('li', '', '', [
    el('code', '', landing.commit),
    el('span', 'id', landing.goal),
    el('span', 'detail', ago(landing.time, now)),
  ]);
}

function render(status: Status): void {
  const { repo } = status;
  const facts = [
    `${repo.branch} at ${repo.commit}, ${ago(repo.time, status.time)}`,
    repo.ahead === null ? 'no upstream' : `${repo.ahead} ahead of upstream`,
    `${repo.changes} uncommitted ${repo.changes === 1 ? 'change' : 'changes'}`,
    `load ${status.load.map(value => value.toFixed(1)).join(' ')}`,
  ];
  const lanes = status.lanes.length
    ? status.lanes.map(lane => laneCard(lane, status.time))
    : [el('p', 'empty', 'No lanes yet. A lane appears when a campaign driver writes lane.json under implementations/<language>/bin/.')];
  main.replaceChildren(
    el('section', 'summary', '', [el('h1', '', `Maxxing on ${status.host}`), el('p', 'facts', facts.join(' · ')), el('p', 'subject', repo.subject)]),
    ...lanes,
    el('section', 'landings', '', [
      el('h2', '', 'Recent landings'),
      el('ul', '', '', status.landings.map(landing => landingRow(landing, status.time))),
    ]),
  );
}

async function refresh(): Promise<void> {
  if (document.hidden) return;
  try {
    // Resolve beside this script so the page also works under a proxy path.
    const response = await fetch(new URL('status.json', import.meta.url), { cache: 'no-store' });
    if (!response.ok) throw new Error(String(response.status));
    render(await response.json() as Status);
    pulse.className = 'live';
    pulse.textContent = 'live';
  } catch {
    pulse.className = 'stale';
    pulse.textContent = 'not responding';
  }
}

document.addEventListener('visibilitychange', () => void refresh());
setInterval(() => void refresh(), refreshMs);
void refresh();
