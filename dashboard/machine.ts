import type { AttemptPhase } from '../implementations/typescript/src/Maxxing/native_events.ts';
import type { Portfolio } from './portfolio.ts';

type Lane = Portfolio['lanes'][number];
const stages = ['Plan', 'Build', 'Check', 'Review', 'Health', 'Land'] as const;
type Stage = typeof stages[number];
const phases: Record<AttemptPhase | 'decision-recorded' | 'health' | 'repairing', Stage> = {
  planning: 'Plan', preparing: 'Build', building: 'Build', repairing: 'Build', checking: 'Check',
  reviewing: 'Review', 'awaiting-approval': 'Review', 'decision-recorded': 'Review',
  'health-checking': 'Health', health: 'Health', landing: 'Land', 'rolling-back': 'Land',
};
const labels: Record<string,string> = { 'goal.deferred':'Build allowance exhausted', 'goal.landed':'Landed', 'goal.escalated':'Escalated', 'attempt.started':'Started',
  'attempt.failed':'Attempt failed', 'review.finished':'Review', 'check.finished':'Checks', 'health.finished':'Health',
  'approval.requested':'Approval requested', 'engine.started':'Engine started', 'goal.queued':'Queued','plan.finished':'Planning finished','plan.empty':'No goal proposed','plan.proposed':'Work proposed','research.recorded':'Research hypothesis saved','plan.skipped':'Planning deferred','plan.failed':'Planning failed','proposal.admitted':'Commissioned','proposal.held':'Held', 'action.applied':'Action applied' };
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
    // Rotate the dial's coordinate system, never the offset <use> instance.
    const icon = svg('g',{class:moving ? 'rotor' : ''});
    icon.append(svg('use',{href:title === 'Worker' ? '#build' : '#review',x:17,y:17,width:26,height:26,
      stroke:color,'stroke-width':1.6}));
    dial.append(icon);
  }
  const text = el('div');
  text.append(el('div','eyebrow',title),el('strong','',value),el('small','',note));
  block.append(dial,text);
  return block;
}

function readyForIdeas(lane: Lane) {
  return !lane.autonomous && !lane.error && !lane.pendingVerification && lane.delivery !== null && !lane.delivery?.stale && !lane.delivery?.pending && lane.total > 0 && lane.total === lane.landed && !lane.attempt && !lane.job &&
    !lane.selected && !lane.queued && !lane.hold && !lane.paused && !lane.draining && !lane.attention.length &&
    (!lane.worker || lane.worker === 'no-ready-goal');
}

function describe(lane: Lane): [string,Stage | null,string,string] {
  if (lane.error) return ['stop',null,'Unavailable','Check the target in the agent'];
  const a = lane.attempt;
  if (a?.live && a.phase === 'awaiting-approval') return ['stop','Review','Approval needed',a.goal ?? 'Review in the agent'];
  if (a?.live && a.phase === 'decision-recorded') return ['wait','Review','Decision recorded','Waiting for the engine'];
  if (a?.live && a.baseline) return ['run','Health','Baseline health',a.goal ?? 'Checking the target'];
  if (a?.live && a.phase === 'rolling-back') return ['run','Land','Rolling back',a.goal ?? 'Restoring the previous tree'];
  if (a?.live) return ['run',phases[a.phase as keyof typeof phases] ?? null,a.phase === 'health-checking' ? 'Candidate health' :
    a.phase ? a.phase[0].toUpperCase()+a.phase.slice(1) : 'Active attempt',a.goal ?? 'Engine running'];
  if (lane.worker === 'delivery') return ['run','Land','Checking delivery','Verifying GitHub and pending work'];
  if (lane.job === 'local') return ['run',null,'Local work',lane.tools.join(' · ') || (lane.hold ? 'Worker on hold' : lane.throttled ? 'Running at lower priority' : 'Operator process running')];
  if (lane.launcherBusy) return ['run',null,'Launcher active','Process activity detected · no engine event for 15+ min'];
  if (lane.checkLauncher) return ['wait',null,'Check launcher','No recent engine event or active attempt'];
  if (lane.job === 'live' && !a) return ['run',null,'Launcher active','No active attempt · '+lane.ready+' ready'];
  if (a) return ['stop',null,'Stale attempt','Heartbeat unconfirmed'];
  const waiting = lane.tickets.map(t=>(t.kind==='live'?'Live':'Local')+' #'+t.position).join(' · ');
  if (lane.queued && lane.hold) return ['wait',null,'Worker on hold',waiting];
  if (lane.hold || lane.paused || lane.draining) return ['stop',null,lane.hold ? 'On hold' : lane.paused ? 'Paused' : 'Draining','New work stopped'];
  if (lane.worker === 'inspect-startup' || lane.worker === 'inspect-startup-limit')
    return ['stop',null,lane.worker === 'inspect-startup-limit' ? 'Startup retry limit' : 'Startup stopped','Operator must verify the repair'];
  if (lane.queued) return ['wait',null,'Waiting for capacity',waiting];
  if (lane.selected) return ['wait',null,'Selected','Waiting for a launch'];
  if (lane.worker === 'PROVIDER-HOLD') return ['stop',null,'Provider on hold','New provider calls stopped'];
  if (lane.worker === 'registry-unavailable') return ['wait',null,'Project list unavailable','Worker will recheck membership'];
  if (lane.worker === 'status-unavailable') return ['wait',null,'Status unavailable','Worker will retry the status check'];
  if (lane.worker === 'inspect-attempt') return ['wait',null,'Attempt needs inspection','Verify the last attempt before retrying'];
  if (lane.worker === 'inspect-evidence') return ['stop',null,'Evidence check stopped','Project operator must verify the last run before dispatch'];
  const wake = lane.wakeAt ? 'Recheck ' + new Date(lane.wakeAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}) : 'Automatic recheck';
  if (lane.budgetUntil && (!lane.worker || lane.worker === 'retry-wait'))
    return ['wait',null,'Build allowance exhausted','Available ' + new Date(lane.budgetUntil).toLocaleString([], {weekday:'short',hour:'2-digit',minute:'2-digit'})];
  if (lane.worker === 'retry-wait') return ['wait',null,'Retry pending',wake];
  if (lane.engine === 'backoff' || lane.worker === 'provider-cooldown') return ['wait',null,'Provider cooldown',wake];
  if (lane.delivery === null || lane.delivery?.stale) return ['wait','Land','Delivery unconfirmed','Waiting for fresh GitHub evidence'];
  if (lane.delivery?.obstacle) {
    const root=lane.delivery.obstacle;
    return [lane.delivery.decisions?'stop':'wait','Land',
      root.affected+' '+(root.affected===1?'change':'changes')+' blocked',root.owner+' · '+root.next];
  }
  if (lane.delivery?.pending) return [lane.delivery.decisions ? 'stop' : 'wait','Land',
    lane.delivery.pending+' outstanding deliveries',lane.delivery.items[0].next];
  if (lane.worker === 'planner-cooldown') return ['wait','Plan','Planning cooldown',wake];
  if (lane.worker === 'rest' || lane.worker === 'empty-pass-limit') return ['wait','Plan','Resting','Waiting for a new goal, revision or direction'];
  if (lane.worker === 'escalations-pending') return ['stop',null,'Recovery stopped','Resolve parked work before planning'];
  if (lane.worker === 'socket-wait') return ['wait',null,'Workspace check pending',wake];
  if (lane.worker === 'startup-wait') return ['wait',null,'Launch deferred',wake];
  const resource = lane.capacity && ({
    cpu:'CPU load is high', load:'System load is high', memory:'Memory pressure', swap:'Swap use is high',
    disk:'Low disk space', thermal:'Thermal limit', 'single-slot':'Single-slot mode',
  } as Record<string,string>)[lane.capacity];
  const capacityWait = resource && resource + ' · automatic recheck';
  if (lane.worker === 'plan') return ['wait',null,'Discovery ready',capacityWait ?? 'Waiting for capacity'];
  if (lane.worker === 'probe') return ['wait',null,'Provider check ready',capacityWait ?? 'Waiting for capacity'];
  if (lane.worker === 'recover') return ['wait',null,'Recovery ready',capacityWait ?? 'Bounded retry'];
  if (lane.pendingVerification) return ['wait',null,'Verify landing','Private change awaiting integration checks'];
  if (lane.worker === 'bootstrap-pending') return ['wait',null,'Setup pending','Waiting for verified project handoff'];
  if (lane.worker === 'decision') return ['stop','Plan','Decision needed','Review held proposal'];
  if (lane.worker?.startsWith('inspect-')) return ['wait',null,'Recovery stopped','Project operator must check the last run'];
  const decision = lane.attention.find(n=>n.kind==='approval');
  if (decision) return ['stop','Review','Approval needed',decision.goal ?? 'Review candidate'];
  if (lane.attention.length && !lane.ready) return ['wait',null,'Parked',lane.attention[0].goal ?? 'No ready goals'];
  if (lane.decisionHistoryLimited && !lane.ready) return ['wait',null,'Partial status','Check the project for remaining decisions'];
  if (lane.parked?.length && !lane.ready) return ['',null,'Idle',(lane.parkedCount ?? lane.parked.length)+' parked · waiting for an authorized retry or new goal'];
  if (lane.ready && capacityWait) return ['wait',null,'Waiting for capacity',capacityWait];
  if (lane.ready) return ['wait',null,'Ready',lane.next ?? 'Waiting for dispatch'];
  return ['',null,'Idle',lane.worker === 'operator-owned' ? 'Operator managed' : readyForIdeas(lane) ? 'Ready for new ideas' : 'No ready goals'];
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
  const native = data.lanes.some(l=>l.autonomous || l.handoff);
  if (!native && data.visits.started && data.time - data.visits.started > 3600000) system('No supervisor visit in the last hour.');
  if (!native && !data.visits.started) system('Supervisor timing unavailable.');
  if (data.photos?.state === 'permission' && !data.photos.local && data.photos.at && data.time-data.photos.at<=3900000) {
    decisions.push({text:'Japan · Check Photos automation access on Wasp. Local Favorites are unavailable.',thread:data.lanes.find(l=>l.project==='japan')?.thread ?? supervisor});
  } else if (data.photos && (['permission','unavailable','timeout','changed-inputs'].includes(data.photos.state ?? '') || (data.photos.at && data.time-data.photos.at>3900000))) {
    notes.push({text:'Japan · Photo check incomplete.',thread:data.lanes.find(l=>l.project==='japan')?.thread ?? supervisor});
  }
  if (!data.online) system('Worker signal missing. Check the agent before restarting.');
  const local = data.lanes.find(l=>l.job==='local');
  if (local && data.lanes.some(l=>l.tickets.some(t=>t.kind==='live'))) {
    system(local.name+' has exclusive use of the test slots for local work. Live jobs can start in queue order when it finishes and capacity allows.');
  }
  for (const lane of data.lanes) {
    const name = lane.name;
    const notice = (text: string) => ({text,thread:lane.thread ?? supervisor});
    if (lane.error) { notes.push(notice(name+' status is unavailable.')); continue; }
    if (lane.decisionHistoryLimited) notes.push(notice(name+' · Decision history is incomplete. Verify the project before acting.'));
    if (lane.worker === 'inspect-startup' || lane.worker === 'inspect-startup-limit')
      decisions.push(notice(name+' · Startup stopped. The project operator must verify the repair before work can resume.'));
    if (lane.worker === 'socket-wait') notes.push(notice(name+' · The last Docker connection failed. The worker will recheck automatically.'));
    if (lane.worker === 'bootstrap-pending') notes.push(notice(name+' is waiting for its verified project handoff.'));
    if (lane.worker === 'escalations-pending') decisions.push(notice(name+' stopped planning. Review its parked goals.'));
    if (lane.worker === 'decision') decisions.push(notice(name+' has a proposal awaiting judgment.'));
    if (lane.worker === 'PROVIDER-HOLD') notes.push(notice(name+' has a provider hold.'));
    if (lane.hold) holds.push(notice(name+' · worker on hold'));
    else if (lane.paused || lane.draining) holds.push(notice(name+(lane.paused ? ' · paused' : ' · draining')));
    if (lane.launcherBusy) notes.push(notice(name+' · The worker is monitoring activity. No new engine event for 15+ minutes.'));
    if (lane.checkLauncher) decisions.push(notice(name+' · Check launcher progress and capacity.'));
    if (lane.pendingVerification && !lane.job && !lane.attempt && !lane.hold && !lane.paused && !lane.draining)
      notes.push(notice(name+' · Project operator to verify and integrate the private landing.'));
    if (lane.delivery === null || lane.delivery?.stale) notes.push(notice(name+' · GitHub delivery needs a fresh check.'));
    else if (lane.delivery?.decisions) decisions.push(notice(name+' · '+lane.delivery.decisions+' delivery decisions. See project details.'));
    else if (lane.delivery?.obstacle) notes.push(notice(name+' · '+lane.delivery.obstacle.owner+' · '+lane.delivery.obstacle.next));
    else if (lane.delivery?.pending) notes.push(notice(name+' · '+lane.delivery.pending+' deliveries pending.'));
    if (readyForIdeas(lane)) ideas.push(notice('Ask MAXXING to queue the next goal for '+name+'.'));
    if (lane.attempt && !lane.attempt.live) notes.push(notice(name+' has a stale attempt.'));
    if (lane.attempt?.live && lane.attempt.phase === 'awaiting-approval' && !lane.attention.some(n=>n.kind==='approval')) {
      decisions.push(notice(name+' is waiting for approval.'));
    }
    for (const task of lane.attention) {
      const goal = task.goal ?? 'goal';
      if (task.kind === 'approval') decisions.push(notice(name+' needs a decision on '+goal+'.'));
      else if (!lane.hold) notes.push(notice(name+' · '+goal+' is blocked.'));
    }
    if (lane.delivery === undefined && data.visits.github[lane.project] === 'diverged' && data.visits.finished && data.time-data.visits.finished <= 3600000)
      notes.push(notice(name+' differed from GitHub at the last check.'));
    if (lane.worker === 'inspect-evidence') notes.push(notice(name+' · Project operator must verify the last run. '+lane.ready+' ready · no automatic retry.'));
    else if (lane.worker === 'inspect-recovery') notes.push(notice(name+' · Automatic recovery stopped. Project operator must check the last run.'));
    else if (lane.worker && /^(inspect|changed|await-review)/.test(lane.worker)) notes.push(notice(name+' · Worker verification pending.'));
  }
  return { decisions, notes, holds, ideas };
}

function renderLane(lane: Lane, data: Portfolio, now: number) {
  const [tone, position, state, subject] = describe(lane);
  const id = 'project-' + lane.project;
  const existing = byId(id) as HTMLDetailsElement | null;
  const row = existing ?? document.createElement('details');
  row.id = id;
  row.className = 'lane '+tone+(!lane.error && lane.attempt?.live && lane.attempt.phase==='rolling-back' ? ' rollback' : '');
  const head = row.querySelector('summary') ?? document.createElement('summary');
  const title = el('div','identity');
  const badge = el('div','pill',state);
  badge.prepend(el('i','lamp'));
  title.append(el('h3','',lane.name),badge,el('div','sub',subject));
  const rail = el('div','track');
  const github = data.visits.github[lane.project] ?? 'unknown';

  for (const label of stages) {
    const station = el('div','station'+(label===position ? ' hot' : ''));
    const disc = el('span','disc');
    const icon = svg('svg',{viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':1.65,
      'stroke-linecap':'round','stroke-linejoin':'round',class:label==='Build' ? 'wheel' : '', 'aria-hidden':'true'});
    icon.append(svg('use',{href:'#'+label.toLowerCase()}));
    disc.append(icon);
    station.append(disc,el('b','',label));
    rail.append(station);
  }
  const track = el('span','return'+(tone === 'wait' ? ' waiting' : ''));
  const arrow = svg('svg',{viewBox:'0 0 20 12','aria-hidden':'true'});
  arrow.append(svg('path',{d:'M9 2 5 6l4 4M5 6h11',fill:'none',stroke:'currentColor',
    'stroke-width':1.6,'stroke-linecap':'round','stroke-linejoin':'round'}));
  track.append(arrow,el('span','',tone === 'wait' ? 'Waiting' : 'Next goal'));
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
    if (lane.worker === 'rest' || lane.worker === 'empty-pass-limit') {
      field('Planning paused','Three passes produced no runnable goal. No timed retry. A new goal can run under existing checks. A new revision or direction reopens planning.');
    }
    if (lane.decisionHistoryLimited) field('Partial status','Decision history exceeded the display limit. Ready and parked totals may be incomplete.');
    const holds = lane.proposalHolds;
    if (holds?.total) {
      const count = holds.total + (holds.total === 1 ? ' proposal held.' : ' proposals held.');
      field('Admission', count + (holds.sourceLimit ? ' ' + holds.sourceLimit + ' exceeded the source size limit at admission. Review the required files before resubmitting.' : ' Review before admission.') + (lane.worker === 'escalations-pending' ? ' Planning is stopped.' : ' Other eligible goals can continue.'));
    }
    const lastPlan = lane.events.find(e => ['plan.finished','plan.empty','plan.proposed','research.recorded','plan.failed'].includes(e.kind));
    if (lastPlan?.kind === 'plan.empty' && lane.worker === 'planner-cooldown') {
      field('Last plan','No goal proposed. The worker will reconsider automatically.');
    }
    if (lastPlan?.kind === 'research.recorded') {
      field('Last plan','Saved an untested hypothesis for a future planning pass. No build requested. No action needed for research.');
    }
    field('Queue',lane.landed+' of '+lane.total+' landed · '+lane.ready+' ready'+(lane.next?' · '+lane.next:''));
    field('Last local landing',lane.last ? [lane.last.goal,lane.last.commit,age(now,lane.last.time)].filter(Boolean).join(' · ') : 'No landing observed');
    if (lane.project==='japan' && data.photos) field('Photo checks',data.photos.state==='hold' ? 'On hold' :
      'Favorites '+(data.photos.local?'checked':'unavailable')+' · shared album '+(data.photos.shared?'checked':'unavailable')+' · '+age(now,data.photos.at));
    const work = lane.attribution;
    field('Queue owner',lane.autonomous ? 'MAXXING · planning enabled' : lane.handoff ? 'MAXXING · pending verified handoff' : lane.worker==='operator-owned' ? 'Operator' : lane.enrolled ? 'MAXXING · reviewed queue' : 'External steering');
    field('Local landings · 24h',work ? work.landed+' total · '+work.planned+' planned by MAXXING · '+work.supplied+' supplied · '+work.unknown+' unknown' : 'Evidence unavailable');
    if (work) {
      field('Execution · 24h',work.verified+' with build, checks, review and health events · '+work.actions+' operator actions');
      field('T3 records · 24h',!work.reported ? 'No attribution records' : work.t3Commits+' direct commits · '+work.t3Integrations+' integrations · reported only');
      field('Latest in window',work.last ? [work.last.origin,work.last.verified?'verified events':'incomplete evidence',work.last.assisted?'operator action':'no action recorded'].join(' · ') : 'No engine landing');
    }
    field('Process', [...lane.tools, lane.job === 'local' ? 'Local operator job' : lane.attempt?.live ? 'Engine attempt' : lane.job ? 'Live launcher' : 'No confirmed job',
      lane.attempt?.live && lane.attempt.since ? 'started '+age(now,lane.attempt.since) : '',lane.hold ? 'Worker on hold' : '',
      ...lane.tickets.map(t=>t.kind+' #'+t.position), lane.throttled ? 'Reduced priority' : ''].filter(Boolean).join(' · '));
    if (lane.parked?.length) {
      const more = (lane.parkedCount ?? lane.parked.length) - lane.parked.length;
      for (const goal of lane.parked) {
        const reason = goal && Object.hasOwn(lane.parkedReasons ?? {},goal) ? lane.parkedReasons?.[goal] : null;
        field('Parked · '+(goal ?? 'goal'), reason || 'Reason unavailable');
      }
      field('Retry', (more > 0 ? more+' more parked. ' : '')+'No automatic retry. A new attempt needs authorization.' +
        (lane.worker === 'escalations-pending' ? ' Resolve parked work before planning.' : ''));
    }
    const pending = data.visits.pending[lane.project];
    field('Follow-up', [lane.attention.map(n=>n.kind+' · '+(n.goal ?? 'goal')).join(', '), pending === undefined ? 'Discovery unavailable' : pending+' '+(pending===1 ? 'opportunity' : 'opportunities')+' at last visit'].filter(Boolean).join(' · '));
    if (lane.delivery) {
      const proof = lane.delivery;
      field(proof.stale ? 'GitHub · stale' : 'GitHub', 'main '+proof.main+' · maxxing/landings '+proof.audit+' · checked '+age(now,proof.observedAt));
      const root=proof.obstacle;
      if (root) field('First obstacle · '+root.goalId,[root.affected+' affected',age(now,root.landedAt),
        root.action,root.check,root.owner,root.next].join(' · '));
      for (const item of proof.items) {
        field(item.goalId+' · '+item.destination, [item.candidate,age(now,item.landedAt),item.stage,
          item.lastAction==='Pushed' ? 'Push attempted' : item.lastAction,
          item.reason,item.decision ? 'Needs you' : null,item.next,item.retryAt ? new Date(item.retryAt).toLocaleString() : null].filter(Boolean).join(' · '));
      }
    } else if (lane.delivery === null) field('GitHub','Delivery unconfirmed · waiting for a fresh check');
    else field('GitHub · '+(lane.project==='maxxing'?'maxxing/landings':'main'), github==='unknown'?'No confirmed report':github+' at last visit · '+age(now,data.visits.finished));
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
function syncGears() {
  // Rebuilt gears share the document clock across snapshots.
  document.querySelectorAll('.rotor,.wheel').forEach(gear=>{
    for (const spin of gear.getAnimations()) spin.startTime = 0;
  });
}
function motionState(stale: boolean) {
  const enabled = motion && !stale;
  const starting = enabled && !document.body.classList.contains('motion');
  document.body.classList.toggle('motion',enabled);
  if (starting) syncGears();
  motionButton.textContent = motion ? 'Pause motion' : 'Enable motion';
}
motionButton.onclick = () => { motion = !motion; motionState(document.body.classList.contains('stale')); };
motionState(true);

function render(data: Portfolio, now: number) {
  const running = data.lanes.filter(l => describe(l)[0] === 'run').length;
  const engines = data.lanes.filter(l => describe(l)[0] === 'run' && l.job !== 'local').length;
  const limit = data.admissionLimit != null && data.admissionLimit < data.maxLive ? ' · limit '+data.admissionLimit : '';
  const load = running > engines ? 'Exclusive local work' : engines+'/'+data.maxLive+' live'+limit;
  const v = data.visits;
  const open = Object.values(v.pending).reduce((a,b)=>a+b,0);
  const visiting = v.started && v.started > (v.finished ?? 0);
  const since = v.started ? (now-v.started)/1800000 : null;
  const { decisions, notes, holds, ideas } = alerts(data);
  const box = byId('message');
  box.className = decisions.length ? '' : notes.length ? 'operations' : 'clear';
  const partial = data.lanes.some(l => !l.error && l.decisionHistoryLimited);
  const heading = decisions.length ? 'Needs you' : partial ? 'Partial decision history' : notes.length ? 'No decisions waiting'
    : ideas.length ? 'Ready for new ideas' : running ? 'Work is moving' : 'No decisions waiting';
  const fingerprint = JSON.stringify([heading,decisions,notes,ideas,holds]);
  if (box.getAttribute('data-alerts') !== fingerprint || document.body.classList.contains('stale')) {
    const lines = [el('h2','',heading)];
    for (const entry of [...decisions,...notes,...ideas,...holds]) {
      if (entry === notes[0]) lines.push(el('h3','ops','Operations'));
      if (entry === ideas[0] && (notes.length || decisions.length)) lines.push(el('h3','ops','Optional feedback'));
      const row = el('p',holds.includes(entry) ? 'notice holds' : 'notice');
      row.append(el('span','',entry.text));
      if (entry.thread) row.append(threadLink(entry.thread));
      lines.push(row);
    }
    box.replaceChildren(...lines);
    box.setAttribute('data-alerts',fingerprint);
  }
  const observed = data.lanes.flatMap(l=>!l.error && l.attribution ? [l.attribution] : []);
  const total = observed.reduce((n,w)=>n+w.landed,0);
  const solo = observed.reduce((n,w)=>n+w.unassisted,0);
  const native = data.lanes.filter(l=>l.autonomous).length;
  byId('hub').replaceChildren(
    !native && data.lanes.some(l=>l.handoff) ? instrument('Supervision',data.online?'Handoff pending':'Unconfirmed',data.online?'Waiting for verification':'Worker signal missing',null,'var(--blue)') :
    native ? instrument('Planning','Automatic',native+' of '+data.lanes.length+' projects',native/data.lanes.length,'var(--blue)') :
    instrument('Supervisor',visiting ? 'Visit open' : 'Last visit', (visiting ? 'Started ' : 'Last ')+age(now,visiting ? v.started : v.finished),since,'var(--blue)'),
    instrument('Worker',data.online ? 'Online' : 'Unconfirmed',load+' · '+data.queueSize+' queued',engines/data.maxLive,data.online?'var(--mint)':'var(--amber)',data.online && engines>0),
    observed.length ? instrument('Unassisted · 24h',observed.length<data.lanes.length ? 'Partial data' : total ? Math.round(100*solo/total)+'% local' : 'No landings',
      solo+' of '+total+' · '+observed.length+'/'+data.lanes.length+' reporting',total?solo/total:null,'var(--mint)') :
    instrument('Discovery',Object.keys(v.pending).length ? open+' open' : 'Unknown','At last visit',null,'var(--amber)'));
  const board = byId('lanes');
  const rows = data.lanes.map(l=>renderLane(l,data,now));
  // Keep expanded rows and keyboard focus during ordinary status updates.
  if (board.children.length !== rows.length || rows.some((row,i)=>board.children[i] !== row)) {
    board.replaceChildren(...rows);
  }
  syncGears();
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
