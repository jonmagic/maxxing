import type { Portfolio } from './portfolio.ts';

type Lane = Portfolio['lanes'][number];
const stages = ['Queue', 'Build', 'Check', 'Review', 'Health', 'Land', 'GitHub'];
const phases: Record<string, number> = { planning: 0, preparing: 0, 'rolling-back': 5, building: 1, repairing: 1, checking: 2, reviewing: 3, 'health-checking': 4, health: 4, landing: 5 };
const labels: Record<string,string> = { 'goal.deferred':'Build allowance exhausted', 'goal.landed':'Landed', 'goal.escalated':'Escalated', 'attempt.started':'Started',
  'attempt.failed':'Attempt failed', 'review.finished':'Review', 'check.finished':'Checks', 'health.finished':'Health',
  'approval.requested':'Approval requested', 'engine.started':'Engine started', 'goal.queued':'Queued', 'action.applied':'Action applied' };
const byId = (id: string) => document.getElementById(id)!;
const svgNS = 'http://www.w3.org/2000/svg';
function el(tag: string, cls = '', text = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}
function svg(tag: string, attrs: Record<string, string | number>) {
  const node = document.createElementNS(svgNS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}
function instrument(title: string, value: string, note: string, fraction: number | null, color: string, moving = false) {
  const block = el('div','instrument');
  const dial = svg('svg',{viewBox:'0 0 60 60',class:'dial','aria-hidden':'true',fill:'none','stroke-width':2});
  dial.append(svg('circle',{cx:30,cy:30,r:27,stroke:'#506067','stroke-dasharray':'1 4.65','stroke-width':4}),
    svg('circle',{cx:30,cy:30,r:21,stroke:'#354349'}));
  if (fraction !== null) dial.append(svg('circle',{cx:30,cy:30,r:21,stroke:color,'stroke-width':3,
    transform:'rotate(-90 30 30)','stroke-dasharray':String(132*Math.min(1,Math.max(0,fraction)))+' 132'}));
  if (title === 'Supervisor') {
    dial.append(svg('path',{d:'M30 17V30L39 35',stroke:color,'stroke-linecap':'round'}));
  } else {
    dial.append(svg('use',{href:title === 'Worker' ? '#build' : '#review',x:17,y:17,width:26,height:26,
      stroke:color,'stroke-width':1.6,class:moving ? 'rotor' : ''}));
  }
  const text = el('div');
  text.append(el('div','eyebrow',title),el('strong','',value),el('small','',note));
  block.append(dial,text);
  return block;
}

function readyForIdeas(lane: Lane) {
  return !lane.error && lane.total > 0 && lane.total === lane.landed && !lane.attempt && !lane.job &&
    !lane.selected && !lane.queued && !lane.hold && !lane.paused && !lane.draining && !lane.attention.length &&
    (!lane.worker || lane.worker === 'no-ready-goal');
}

function describe(lane: Lane): [string,number,string,string] {
  if (lane.error) return ['stop',-1,'Unavailable','Check the target in the agent'];
  const a = lane.attempt;
  if (a?.live && a.phase === 'awaiting-approval') return ['stop',3,'Approval needed',a.goal ?? 'Review in the agent'];
  if (a?.live && a.baseline) return ['run',4,'Baseline health',a.goal ?? 'Checking the target'];
  if (a?.live) return ['run',phases[a.phase ?? ''] ?? -1,a.phase === 'health-checking' ? 'Health check' :
    a.phase ? a.phase[0].toUpperCase()+a.phase.slice(1) : 'Active attempt',a.goal ?? 'Engine running'];
  if (lane.job === 'local') return ['run',-1,'Local work',lane.tools.join(' · ') || (lane.hold ? 'Worker on hold' : lane.throttled ? 'Running at lower priority' : 'Operator process running')];
  if (lane.job === 'live' && !a) return ['run',0,'Engine running','Between attempt phases'];
  if (a) return ['stop',-1,'Stale attempt','Heartbeat unconfirmed'];
  const waiting = lane.tickets.map(t=>(t.kind==='live'?'Live':'Local')+' #'+t.position).join(' · ');
  if (lane.queued && lane.hold) return ['wait',0,'Worker on hold',waiting];
  if (lane.hold || lane.paused || lane.draining) return ['stop',0,lane.hold ? 'On hold' : lane.paused ? 'Paused' : 'Draining','New work stopped'];
  if (lane.queued) return ['wait',0,'Waiting for capacity',waiting];
  if (lane.selected) return ['wait',0,'Selected','Waiting for a launch'];
  if (lane.worker === 'PROVIDER-HOLD') return ['stop',0,'Provider on hold','New provider calls stopped'];
  if (lane.budgetUntil && (!lane.worker || lane.worker === 'retry-wait'))
    return ['wait',-1,'Build allowance exhausted','Available ' + new Date(lane.budgetUntil).toLocaleString([], {weekday:'short',hour:'2-digit',minute:'2-digit'})];
  if (lane.worker === 'retry-wait') return ['wait',0,'Retry pending','Waiting for backoff'];
  if (lane.engine === 'backoff' || lane.worker === 'provider-cooldown') return ['wait',0,'Cooling down','Waiting for provider'];
  if (lane.attention.length) return ['stop',lane.attention.some(n=>n.kind==='approval') ? 3 : 0,'Needs review',lane.attention[0].goal ?? 'Check the agent'];
  if (lane.ready) return ['wait',0,'Ready',lane.next ?? 'Waiting for dispatch'];
  return ['',-1,'Idle',lane.worker === 'operator-owned' ? 'Operator managed' : readyForIdeas(lane) ? 'Ready for new ideas' : 'No ready goals'];
}

function threadLink(thread: NonNullable<Lane['thread']>) {
  const link = el('a','thread','T3 · '+thread.title+' ↗');
  link.setAttribute('href',thread.href);
  link.setAttribute('target','_blank');
  link.setAttribute('rel','noopener noreferrer');
  return link;
}

function alerts(data: Portfolio) {
  type Notice = { text: string; thread: Lane['thread'] };
  const notes: Notice[] = [];
  const decisions: Notice[] = [];
  const holds: Notice[] = [];
  const ideas: Notice[] = [];
  const supervisor = data.lanes.find(l=>l.project==='maxxing')?.thread ?? null;
  const system = (text: string) => notes.push({text,thread:supervisor});
  if (data.visits.started && data.time - data.visits.started > 3600000) system('No supervisor visit in the last hour.');
  if (!data.visits.started) system('Supervisor timing unavailable.');
  if (!data.online) system('Worker signal missing. Check the agent before restarting.');
  for (const lane of data.lanes) {
    const name = lane.name;
    const notice = (text: string) => ({text,thread:lane.thread ?? supervisor});
    if (lane.error) { notes.push(notice(name+' status is unavailable.')); continue; }
    if (lane.worker === 'PROVIDER-HOLD') notes.push(notice(name+' has a provider hold.'));
    if (lane.hold) holds.push(notice(name+' · worker on hold'));
    else if (lane.paused || lane.draining) holds.push(notice(name+(lane.paused ? ' · paused' : ' · draining')));
    if (readyForIdeas(lane)) ideas.push(notice('Suggest the next goal for '+name+' in the agent.'));
    if (lane.attempt && !lane.attempt.live) notes.push(notice(name+' has a stale attempt.'));
    if (lane.attempt?.live && lane.attempt.phase === 'awaiting-approval' && !lane.attention.some(n=>n.kind==='approval')) {
      decisions.push(notice(name+' is waiting for approval.'));
    }
    for (const task of lane.attention) {
      const goal = task.goal ?? 'goal';
      if (task.kind === 'approval') decisions.push(notice(name+' needs a decision on '+goal+'.'));
      else if (!lane.hold) notes.push(notice(name+' · '+goal+' is blocked.'));
    }
    if (data.visits.github[lane.project] === 'diverged') notes.push(notice(name+' has diverged from GitHub.'));
    if (lane.worker && /^(inspect|changed|await-review)/.test(lane.worker)) notes.push(notice(name+' needs a worker review.'));
  }
  return { decisions, notes, holds, ideas };
}

function renderLane(lane: Lane, data: Portfolio, now: number) {
  const [tone, position, state, subject] = describe(lane);
  const id = 'project-' + lane.project;
  const existing = byId(id) as HTMLDetailsElement | null;
  const row = existing ?? document.createElement('details');
  row.id = id;
  row.className = 'lane '+tone;
  const head = row.querySelector('summary') ?? document.createElement('summary');
  const title = el('div','identity');
  const badge = el('div','pill',state);
  badge.prepend(el('i','lamp'));
  title.append(el('h3','',lane.name),badge,el('div','sub',subject));
  const rail = el('div','track');
  const github = data.visits.github[lane.project] ?? 'unknown';

  for (const [i,label] of stages.entries()) {
    const past = !lane.error && tone === 'run' && i < position && lane.attempt?.live && !lane.attempt.baseline && lane.attempt.phase !== 'rolling-back';
    const station = el('div','station'+(i===position ? ' hot' : past ? ' past' : ''));
    const disc = el('span','disc');
    const icon = svg('svg',{viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':1.65,
      'stroke-linecap':'round','stroke-linejoin':'round',class:i===1 ? 'wheel' : '', 'aria-hidden':'true'});
    icon.append(svg('use',{href:'#'+label.toLowerCase()}));
    disc.append(icon);
    station.append(disc,el('b','',label));
    if (i===6) {
      station.title = 'Last supervisor report · '+github;
      const tone = github === 'current' || github === 'pushed' ? 'live' : github === 'held' || github === 'diverged' ? 'amber' : 'muted';
      const report = el('span','report '+tone);
      report.setAttribute('aria-label', station.title);
      disc.append(report);
    }
    rail.append(station);
  }
  const track = el('span','return'+(tone === 'run' && position < 0 ? ' local' : ''));
  const arrow = svg('svg',{viewBox:'0 0 20 12','aria-hidden':'true'});
  arrow.append(svg('path',{d:'M9 2 5 6l4 4M5 6h11',fill:'none',stroke:'currentColor',
    'stroke-width':1.6,'stroke-linecap':'round','stroke-linejoin':'round'}));
  track.append(arrow);
  rail.append(track);
  head.replaceChildren(title,rail,el('span','chev'));
  if (!existing) row.append(head);
  const detail = el('div','detail');
  const field = (label: string, value: string) => {
    const line = el('p','',value);
    line.prepend(el('span','eyebrow',label));
    detail.append(line);
  };
  if (!lane.error) {
    field('Queue',lane.landed+' of '+lane.total+' landed · '+lane.ready+' ready'+(lane.next?' · '+lane.next:''));
    field('Last local landing',lane.last ? [lane.last.goal,lane.last.commit,age(now,lane.last.time)].filter(Boolean).join(' · ') : 'No landing observed');
    field('Process', [...lane.tools, lane.job === 'local' ? 'Local operator job' : lane.attempt?.live ? 'Engine attempt' : lane.job ? 'Live launcher' : 'No confirmed job',
      lane.attempt?.live && lane.attempt.since ? 'started '+age(now,lane.attempt.since) : '',lane.hold ? 'Worker on hold' : '',
      ...lane.tickets.map(t=>t.kind+' #'+t.position), lane.throttled ? 'Reduced priority' : ''].filter(Boolean).join(' · '));
    const pending = data.visits.pending[lane.project];
    field('Follow-up', [lane.attention.map(n=>n.kind+' · '+(n.goal ?? 'goal')).join(', '), pending === undefined ? 'Discovery unavailable' : pending+' open '+(pending===1 ? 'opportunity' : 'opportunities')].filter(Boolean).join(' · '));
    field('GitHub · '+(lane.project==='maxxing'?'maxxing/landings':'main'), github==='unknown'?'No confirmed report':github+' at last visit · '+age(now,data.visits.finished));
  }
  if (lane.thread) {
    const owner = el('p');
    owner.append(el('span','eyebrow','Conversation'),threadLink(lane.thread));
    detail.append(owner);
  }
  row.querySelector('.detail')?.remove();
  row.append(detail);
  return row;
}

function age(now: number, at: number | null) {
  if (!at) return 'unknown';
  const seconds = Math.max(0,Math.floor((now-at)/1000));
  return seconds<60 ? 'just now' : seconds<3600 ? Math.floor(seconds/60)+'m ago' : seconds<86400 ? Math.floor(seconds/3600)+'h ago' : Math.floor(seconds/86400)+'d ago';
}

let saved: Portfolio | undefined;
let last = 0;
let confirmed = 0;
let motion = !matchMedia('(prefers-reduced-motion: reduce)').matches;
const motionButton = byId('motion') as HTMLButtonElement;
function motionState(stale: boolean) {
  document.body.classList.toggle('motion',motion && !stale);
  motionButton.textContent = motion ? 'Pause motion' : 'Enable motion';
}
motionButton.onclick = () => { motion = !motion; motionState(document.body.classList.contains('stale')); };
motionState(true);

function render(data: Portfolio, now: number) {
  const running = data.lanes.filter(l => describe(l)[0] === 'run').length;
  const engines = data.lanes.filter(l => describe(l)[0] === 'run' && l.job !== 'local').length;
  const load = running > engines ? (running-engines)+' local' : engines+' live';
  const v = data.visits;
  const open = Object.values(v.pending).reduce((a,b)=>a+b,0);
  const visiting = v.started && v.started > (v.finished ?? 0);
  const since = v.started ? (now-v.started)/1800000 : null;
  const { decisions, notes, holds, ideas } = alerts(data);
  const box = byId('message');
  box.className = decisions.length || notes.length ? '' : 'clear';
  const heading = decisions.length ? 'Decision needed in the agent' : notes.length ? 'Check in with the agent'
    : ideas.length ? 'Ready for new ideas' : running ? 'Work is moving' : 'No decisions waiting';
  const fingerprint = JSON.stringify([heading,decisions,notes,ideas,holds]);
  if (box.getAttribute('data-alerts') !== fingerprint || document.body.classList.contains('stale')) {
    const lines = [el('h2','',heading)];
    for (const entry of [...decisions,...notes,...ideas,...holds]) {
      const row = el('p',holds.includes(entry) ? 'notice holds' : 'notice');
      row.append(el('span','',entry.text));
      if (entry.thread) row.append(threadLink(entry.thread));
      lines.push(row);
    }
    box.replaceChildren(...lines);
    box.setAttribute('data-alerts',fingerprint);
  }
  byId('hub').replaceChildren(
    instrument('Supervisor',visiting ? 'Visit open' : 'Every 30 min', (visiting ? 'Started ' : 'Last ')+age(now,visiting ? v.started : v.finished),since,'var(--blue)'),
    instrument('Worker',data.online ? 'Online' : 'Unconfirmed',load+' · '+data.queueSize+' queued',engines/3,data.online?'var(--mint)':'var(--amber)',data.online && engines>0),
    instrument('Discovery',Object.keys(v.pending).length ? open+' open' : 'Unknown','At last visit',null,'var(--amber)'));
  const board = byId('lanes');
  const rows = data.lanes.map(l=>renderLane(l,data,now));
  // Keep expanded rows and keyboard focus during ordinary status updates.
  if (board.children.length !== rows.length || rows.some((row,i)=>board.children[i] !== row)) {
    board.replaceChildren(...rows);
  }
  const events = data.lanes.flatMap(l=>l.error ? [] : l.events.map(e=>({...e,name:l.name}))).sort((a,b)=>b.ts-a.ts);
  const entries = events.slice(0,6).map(e=>{
    const line = el('div','row');
    line.append(el('strong','',e.name),el('span',e.kind==='goal.landed'?'live':e.outcome==='failed'||e.kind==='goal.escalated'?'amber':'',
      [labels[e.kind]+(e.outcome?' '+e.outcome:''),e.goal].filter(Boolean).join(' · ')),el('time','',age(now,e.ts)));
    return line;
  });
  byId('events').replaceChildren(...(entries.length ? entries : [el('p','muted','No recent events recorded.')]));
  document.querySelectorAll<HTMLElement>('.board,.lower').forEach(node=>node.hidden=false);
}

let server = '';
let state = 'Live';
function fresh() {
  const stale = !last || Date.now()-last>18000;
  document.body.classList.toggle('stale',stale);
  motionState(stale);
  const badge = byId('connection');
  badge.className = 'badge mono '+(stale?'amber':'live');
  badge.querySelector('span')!.textContent = stale ? 'Offline' : state;
  if (stale && byId('message').firstElementChild?.textContent !== 'Live updates unavailable') {
    byId('message').className = '';
    byId('message').replaceChildren(el('h2','','Live updates unavailable'),el('p','',last?'Last confirmed '+age(Date.now(),last)+'. Showing the last snapshot.':'Waiting for the portfolio. Retrying automatically.'));
  }
}
function receive(data: Portfolio & {serverId?:string}, beat=false) {
  if (server && data.serverId && server !== data.serverId) { location.reload(); return; }
  if (data.serverId) server = data.serverId;
  if (!data.time || beat && !saved || data.time <= confirmed) return;
  confirmed = data.time;
  const stale = document.body.classList.contains('stale');
  last = Date.now();
  if (!beat) saved = data;
  if (saved && (!beat || stale || data.time-saved.time>=30000)) {
    saved.time = data.time;
    render(saved,data.time);
  }
  byId('updated').textContent = new Date(data.time).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'});
  fresh();
}
let polling: ReturnType<typeof setInterval> | undefined;
async function poll() {
  if (document.hidden) return;
  try {
    const response = await fetch(new URL('status.json',import.meta.url),{cache:'no-store'});
    if (response.ok) receive(await response.json());
  } catch { /* The freshness timer stops motion if the server is unreachable. */ }
}
function fallback() {
  state='Polling';
  if (polling === undefined) { polling=setInterval(poll,5000); void poll(); }
}
if (typeof EventSource === 'undefined') fallback();
else {
  const stream = new EventSource(new URL('events',import.meta.url));
  stream.addEventListener('snapshot',event=>{
    state='Live';
    clearInterval(polling); polling=undefined;
    receive(JSON.parse(event.data));
  });
  stream.addEventListener('beat',event=>receive(JSON.parse((event as MessageEvent).data),true));
  stream.onerror = fallback;
}
setInterval(fresh,3000);
document.addEventListener('visibilitychange',()=>{ if (!document.hidden) { fresh(); void poll(); } });
