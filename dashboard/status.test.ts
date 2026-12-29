import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { goalHash, targetGoalHash } from '../implementations/typescript/src/Maxxing/native_contracts.ts';
import { markdownContractHash } from '../implementations/typescript/src/Maxxing/native_markdown_goals.ts';
import { createDashboard } from './http.ts';
import type { Dashboard } from './http.ts';
import { buildCapabilities, buildEvidence, buildLearning, buildPlanning, collectMission, collectStatus, identityOf, phaseDurations, readEvents, summarizeInference } from './status.ts';
import type { EngineEvent, Status, TargetRun } from './status.ts';

const here = dirname(fileURLToPath(import.meta.url));
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

type Fixture = { root: string; repo: string; target: TargetRun; git: (...args: string[]) => string; land: (goal: string, hash?: string) => string };

// Each fixture is a disposable checkout, bare target store, and state directory.
function fixture(manifest: unknown = { goals: [{ id: 'example', title: 'Example' }] }, name = 'target'): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-dashboard-'));
  const repo = join(root, 'checkout');
  const store = join(root, `${name}.git`);
  const state = join(root, 'state');
  const path = join(root, 'queue.json');
  function git(...args: string[]): string {
    return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root, encoding: 'utf8', env: {
        PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
    }).trim();
  }
  git('init', '-q', '--template=', '--initial-branch=main', repo);
  git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'Baseline');
  mkdirSync(state);
  writeFileSync(path, typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  const sync = () => {
    rmSync(store, { recursive: true, force: true });
    git('clone', '--quiet', '--bare', '--template=', repo, store);
  };
  sync();
  const land = (goal: string, hash?: string) => {
    writeFileSync(join(repo, `${goal}.txt`), `${hash ?? ''}\n`);
    git('-C', repo, 'add', '.');
    git('-C', repo, 'commit', '-q', '-m', `Land ${goal}`, '-m', `Goal-Id: ${goal}${hash ? `\nContract-Hash: ${hash}` : ''}`);
    sync();
    return git('-C', repo, 'rev-parse', 'HEAD');
  };
  return { root, repo, target: { store, state, manifest: path }, git, land };
}

const clean = (...fixtures: Pick<Fixture, 'root'>[]) => { for (const item of fixtures) rmSync(item.root, { recursive: true, force: true }); };
const write = (item: Plain, file: string, document: unknown) => {
  mkdirSync(dirname(join(item.target.state, file)), { recursive: true });
  writeFileSync(join(item.target.state, file), typeof document === 'string' ? document : JSON.stringify(document));
};

test('engine rollback reopens a goal; human revert leaves it landed', async () => {
  const item = fixture();
  try {
    const landing = item.land('example');
    const status = () => collectStatus(item.repo, [item.target]);
    assert.equal((await status()).runs[0].goals[0].state, 'landed');
    item.git('-C', item.repo, 'revert', '--no-edit', landing);
    assert.equal((await status()).landings[0].goal, 'example');

    const baselineTree = item.git('-C', item.repo, 'rev-parse', `${landing}^1^{tree}`);
    const rollback = item.git(`--git-dir=${item.target.store}`, 'commit-tree', baselineTree, '-p', landing, '-m', 'Restore baseline', '-m', `Rollback-Of: ${landing}`);
    item.git(`--git-dir=${item.target.store}`, 'update-ref', 'refs/heads/main', rollback, landing);
    const snapshot = await status();
    assert.equal(snapshot.runs[0].goals[0].state, 'ready');
    assert.deepEqual(snapshot.runs[0].landings, []);
  } finally {
    clean(item);
  }
});

test('landing follows the Contract-Hash, falling back to Goal-Id only for legacy commits', async () => {
  const goal = { id: 'example', ambitionId: 'fixture', title: 'Example', body: 'Original contract',
    editableFiles: ['example.txt'], contextFiles: [], checks: [{ args: ['true'], expectedOutput: '' }] };
  const item = fixture({ goals: [goal] });
  try {
    item.land('example', sha('some other contract'));
    let [run] = (await collectStatus(item.repo, [item.target])).runs;
    assert.equal(run.goals[0].state, 'ready');
    assert.equal(run.goals[0].revised, true);

    item.land('example', targetGoalHash(goal));
    [run] = (await collectStatus(item.repo, [item.target])).runs;
    assert.equal(run.goals[0].state, 'landed');
    assert.equal(run.goals[0].revised, false);
    writeFileSync(item.target.manifest, JSON.stringify({ goals: [{ ...goal, language: 'typescript' }] }));
    item.land('example', goalHash({ ...goal, language: 'typescript' }));
    [run] = (await collectStatus(item.repo, [item.target])).runs;
    assert.equal(run.goals[0].state, 'landed');
  } finally {
    clean(item);
  }
  const legacy = fixture();
  try {
    legacy.land('example');
    assert.equal((await collectStatus(legacy.repo, [legacy.target])).runs[0].goals[0].state, 'landed');
  } finally {
    clean(legacy);
  }
});

test('one broken target degrades only its own card', async () => {
  const good = fixture(undefined, 'good');
  const corrupt = fixture('{ not json', 'corrupt');
  const missing = fixture(undefined, 'missing');
  try {
    good.land('example');
    rmSync(missing.target.store, { recursive: true });
    const status = await collectStatus(good.repo, [good.target, corrupt.target, missing.target]);
    assert.equal(status.runs.length, 3);
    assert.equal(status.runs[0].error, null);
    assert.equal(status.runs[0].goals[0].state, 'landed');
    for (const run of status.runs.slice(1)) {
      assert.equal(run.engine.state, 'error');
      assert.match(run.error ?? '', /^[A-Za-z ]+$/);
    }
    assert.doesNotMatch(JSON.stringify(status), new RegExp(good.root.replaceAll('/', '\\/')));
  } finally {
    clean(good, corrupt, missing);
  }
});

test('Markdown lands by semantic contract hash, not file bytes or scheduling metadata', async () => {
  const item = fixture();
  try {
    const goals = join(item.root, 'project', '.maxxing', 'goals');
    mkdirSync(goals, { recursive: true });
    const alpha = { id: 'alpha', title: 'Alpha goal', body: 'Do alpha.', approval: 'human' as const,
      paths: ['src/b.ts', 'src/a.ts'], checks: ['true'], metric: 'Fixture marker' };
    const path = join(goals, 'alpha.md');
    const render = (metric: string) => `---\r\nid: alpha\r\ntitle: Alpha goal\r\napproval: required\r\npriority: 7\r\npaths: [src/a.ts, src/b.ts]\r\nchecks: ["true"]\r\nmetric: ${metric}\r\n---\r\nDo alpha.   \r\n`;
    writeFileSync(path, render(alpha.metric));
    writeFileSync(join(goals, 'beta.md'), '---\ntitle: Beta goal\ndependsOn:\n  - alpha\n---\nDo beta.\n');
    item.land('alpha', markdownContractHash(alpha));
    const target = { ...item.target, manifest: goals };
    let [run] = (await collectStatus(item.repo, [target])).runs;
    assert.deepEqual(run.goals.map(goal => [goal.id, goal.title, goal.state]), [['alpha', 'Alpha goal', 'landed'], ['beta', 'Beta goal', 'ready']]);
    writeFileSync(path, render('Changed marker'));
    [run] = (await collectStatus(item.repo, [target])).runs;
    assert.deepEqual(run.goals.map(goal => [goal.id, goal.state, goal.revised]), [['alpha', 'ready', true], ['beta', 'waiting', false]]);
  } finally {
    clean(item);
  }
});

test('an active attempt is live only while its process exists', async () => {
  const item = fixture();
  try {
    const finished = spawnSync(process.execPath, ['-e', '']).pid;
    const attempt = (pid: number) => ({
      version: 1, pid, goalId: 'example', contractHash: sha('x'), attemptId: 'a1', attemptNumber: 2, strategy: 'direct',
      phase: 'checking', provider: 'alpha', model: 'm1', startedAt: new Date(Date.now() - 90000).toISOString(),
      updatedAt: new Date().toISOString(), baseCommit: 'abcdef1',
    });
    write(item, 'active-attempt.json', attempt(process.pid));
    let [run] = (await collectStatus(item.repo, [item.target])).runs;
    assert.equal(run.engine.state, 'active');
    assert.equal(run.engine.active?.live, true);
    assert.equal(run.engine.active?.phase, 'checking');

    write(item, 'active-attempt.json', attempt(finished));
    [run] = (await collectStatus(item.repo, [item.target])).runs;
    assert.equal(run.engine.state, 'stale');
    assert.equal(run.engine.active?.live, false);

    rmSync(join(item.target.state, 'active-attempt.json'));
    write(item, 'paused.json', { pausedAt: new Date().toISOString(), reason: 'Operator pause' });
    [run] = (await collectStatus(item.repo, [item.target])).runs;
    assert.equal(run.engine.state, 'paused');
    write(item, 'provider-health.json', { providers: { alpha: { status: 'down', consecutiveFailures: 3, backoffUntil: Date.now() + 60000, lastCategory: 'rate-limit' } } });
    rmSync(join(item.target.state, 'paused.json'));
    [run] = (await collectStatus(item.repo, [item.target])).runs;
    assert.equal(run.engine.state, 'backoff');
  } finally {
    clean(item);
  }
});

async function serve(item: Fixture, controls = { pause: false, task: false }): Promise<{ dashboard: Dashboard; url: string }> {
  const dashboard = createDashboard({
    repo: item.repo, targets: [item.target], base: '', page: '<html><head></head><body></body></html>', script: 'void 0',
    controls, host: '127.0.0.1',
  });
  await new Promise<void>(resolve => dashboard.server.listen(0, '127.0.0.1', resolve));
  const address = dashboard.server.address();
  return { dashboard, url: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}` };
}

test('status, events, and detail endpoints stay bounded and validated', async () => {
  const item = fixture();
  const secret = `ghp_${'a'.repeat(36)}`;
  write(item, 'escalations/example.json', {
    goalId: 'example', reason: `The provider returned ${secret}`, category: 'check-failed', updatedAt: new Date().toISOString(),
    attempts: [{ attemptNumber: 1, strategy: 'direct', outcome: 'failed', category: 'check-failed', ts: new Date().toISOString() }],
  });
  write(item, 'events.jsonl', `${JSON.stringify({ version: 1, ts: new Date().toISOString(), kind: 'attempt.failed', goalId: 'example', category: 'check-failed', summary: 'Check failed' })}\n`);
  const { dashboard, url } = await serve(item);
  try {
    const status = await (await fetch(`${url}/status.json`)).json() as Status;
    assert.equal(status.serverId, dashboard.serverId);
    assert.equal(status.triage.needsYou, 1);
    assert.equal(status.runs[0].needsYou[0].goalId, 'example');

    const detail = await fetch(`${url}/api/detail?target=target&goal=example`);
    assert.equal(detail.status, 200);
    const body = await detail.text();
    assert.doesNotMatch(body, /ghp_/);
    assert.equal(JSON.parse(body).escalation.attempts.length, 1);
    assert.equal((await fetch(`${url}/api/detail?target=..%2Fetc&goal=example`)).status, 400);
    assert.equal((await fetch(`${url}/api/detail?target=target&goal=..%2F..%2Fpasswd`)).status, 404);
    assert.equal((await fetch(`${url}/api/detail?target=target&goal=missing`)).status, 404);

    const stream = await fetch(`${url}/events`);
    assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const reader = stream.body!.getReader();
    let seen = '';
    while (!seen.includes('event: snapshot')) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += new TextDecoder().decode(value);
    }
    await reader.cancel();
    assert.match(seen, /event: hello\ndata: {"serverId":"[a-f0-9]+"}/);
    assert.match(seen, /event: snapshot/);
  } finally {
    dashboard.close();
    clean(item);
  }
});

test('attention follows valid actions from any client and reopens on a different attempt', async () => {
  const item = fixture();
  const goalId = 'example', commit = 'a'.repeat(40), ts = new Date().toISOString();
  const needs = async () => (await collectStatus(item.repo, [item.target])).runs[0].needsYou.map(n=>n.kind);
  const request = (attemptId:string) => JSON.stringify({version:1,ts,goalId,attemptId,commit,kind:'approval.requested'})+'\n';
  try {
    write(item, 'events.jsonl', request('first'));
    const decision = {goalId,expectedAttemptId:'first',expectedCommit:commit,decision:'approve',decidedAt:ts};
    write(item,'approvals/example.json',{...decision,expectedCommit:'b'.repeat(40)});
    assert.deepEqual(await needs(),['approval']);
    write(item,'approvals/example.json',decision);
    assert.deepEqual(await needs(),[]);
    write(item,'events.jsonl',request('first')+request('second'));
    assert.deepEqual(await needs(),['approval']);
    write(item,'events.jsonl','');
    write(item,'escalations/example.json',{goalId,category:'patch-failed',attempts:[]});
    write(item,'dismissed/example.json',{goalId:'other',dismissedAt:ts});
    write(item,'retry-requests/example.json',{goalId,resetBudget:'false',requestedAt:ts});
    assert.deepEqual(await needs(),['escalation']);
    write(item,'retry-requests/example.json',{goalId,resetBudget:false,requestedAt:ts});
    assert.deepEqual(await needs(),[]);
    write(item,'retry-requests/example.json',{goalId,resetBudget:true,requestedAt:ts});
    assert.deepEqual(await needs(),[]);
    rmSync(join(item.target.state,'retry-requests/example.json'));
    assert.deepEqual(await needs(),['escalation']);
    item.land(goalId);
    assert.deepEqual(await needs(),[]);
  } finally { clean(item); }
});

test('steering is read only by default and every write is checked', async () => {
  const item = fixture();
  const commit = 'a'.repeat(40);
  const event = { version: 1, ts: new Date().toISOString(), goalId: 'example', commit, summary: 'Candidate ready' };
  write(item, 'events.jsonl', [
    { ...event, kind: 'approval.requested', attemptId: 'a1' },
    { ...event, kind: 'approval.cancelled', attemptId: 'old' },
    { ...event, kind: 'approval.stale', attemptId: 'old' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const readOnly = await serve(item);
  const post = (url: string, action: string, body: unknown, token?: string) => fetch(`${url}/api/actions/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-maxxing-token': token } : {}) }, body: JSON.stringify(body),
  });
  try {
    assert.equal((await post(readOnly.url, 'pause', { target: 'target' })).status, 403);
    assert.doesNotMatch(await (await fetch(`${readOnly.url}/`)).text(), /maxxing-token/);
    assert.equal(existsSync(join(item.target.state, 'paused.json')), false);
  } finally {
    readOnly.dashboard.close();
  }

  const { dashboard, url } = await serve(item, { pause: true, task: true });
  try {
    const page = await (await fetch(`${url}/`)).text();
    const token = /name="maxxing-token" content="([a-f0-9]{48})"/.exec(page)?.[1];
    assert.ok(token);
    assert.equal((await post(url, 'pause', { target: 'target' })).status, 403);
    assert.equal((await post(url, 'pause', { target: 'target' }, 'wrong')).status, 403);
    assert.equal((await post(url, 'pause', { target: 'missing' }, token)).status, 400);

    assert.equal((await post(url, 'pause', { target: 'target', reason: 'Lunch' }, token)).status, 200);
    assert.equal(JSON.parse(readFileSync(join(item.target.state, 'paused.json'), 'utf8')).reason, 'Lunch');
    assert.equal(((await (await fetch(`${url}/status.json`)).json()) as Status).runs[0].engine.state, 'paused');
    assert.equal((await post(url, 'resume', { target: 'target' }, token)).status, 200);
    assert.equal(existsSync(join(item.target.state, 'paused.json')), false);

    const stale = await post(url, 'approve', { target: 'target', goal: 'example', expectedAttemptId: 'old', expectedCommit: commit }, token);
    assert.equal(stale.status, 409);
    assert.equal(existsSync(join(item.target.state, 'approvals', 'example.json')), false);
    const ok = await post(url, 'approve', { target: 'target', goal: 'example', expectedAttemptId: 'a1', expectedCommit: commit }, token);
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(readFileSync(join(item.target.state, 'approvals', 'example.json'), 'utf8')).decision, 'approve');
    assert.equal((await post(url, 'approve', { target: 'target', goal: 'example', expectedAttemptId: 'a1', expectedCommit: commit }, token)).status, 409);

    assert.equal((await post(url, 'retry', { target: 'target', goal: 'example', guidance: `Try again\n${'x'.repeat(900)}` }, token)).status, 200);
    const retry = JSON.parse(readFileSync(join(item.target.state, 'retry-requests', 'example.json'), 'utf8'));
    assert.equal(retry.resetBudget, true);
    assert.ok(retry.guidance.length <= 500 && !retry.guidance.includes('\n'));
    assert.equal((await post(url, 'dismiss', { target: 'target', goal: '../x' }, token)).status, 400);

    const events = readFileSync(join(item.target.state, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events.filter(event => event.kind === 'action.applied').map(event => event.category), ['pause', 'resume', 'approve', 'retry']);
  } finally {
    dashboard.close();
    clean(item);
  }

  const limited = fixture();
  const pauseOnly = await serve(limited, { pause: true, task: false });
  try {
    const token = /content="([a-f0-9]{48})"/.exec(await (await fetch(`${pauseOnly.url}/`)).text())?.[1];
    const response = await post(pauseOnly.url, 'retry', { target: 'target', goal: 'example' }, token);
    assert.equal(response.status, 403);
  } finally {
    pauseOnly.dashboard.close();
    clean(limited);
  }
});

test('browser renders operator-visible text as text, not markup', async () => {
  class Node {
    tag = ''; className = ''; id = ''; title = ''; textContent = ''; children: Node[] = []; attributes = new Map<string, string>();
    style: Record<string, string> = {};
    append(...nodes: Node[]) { this.children.push(...nodes); }
    replaceChildren(...nodes: Node[]) { this.children = nodes; }
    addEventListener() {}
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    hasAttribute(name: string) { return this.attributes.has(name); }
    removeAttribute(name: string) { this.attributes.delete(name); }
    get lastChild() { return this.children.at(-1) ?? null; }
  }
  const text = (node: Node): string => [node.textContent, ...node.children.map(text)].join(' ');
  const tags = (node: Node): string[] => [node.tag, ...node.children.flatMap(tags)];
  const main = new Node();
  const drawer = new Node();
  const document = {
    hidden: false,
    querySelector: (selector: string) => selector === 'main' ? main : selector === '#drawer' ? drawer : null,
    querySelectorAll: () => [],
    createElement: (tag: string) => Object.assign(new Node(), { tag }),
    createTextNode: (value: string) => Object.assign(new Node(), { tag: '#text', textContent: value }),
    addEventListener() {},
  };
  const payload = '<img src=x onerror=alert(1)>';
  const run = {
    id: 'target', name: payload, error: null, notices: [], landings: [], escalations: [], approvals: [], needsYou: [],
    goals: [{ id: 'example', title: 'Example', state: 'parked', failures: 3, commit: null, reason: payload, revised: false, dismissed: false, retryRequested: false }],
    engine: { state: 'idle', paused: null, draining: null, active: null, providers: [], events: [{ ts: Date.now(), kind: 'attempt.failed', goalId: 'example', category: 'check-failed', summary: payload }] },
    stats: { landed: 0, firstTry: 0, firstTryKnown: 0, firstTryRate: null, failures: [{ category: 'check-failed', count: 3 }] },
  };
  const status = {
    host: 'host', time: Date.now(), generatedAt: '', serverId: 'one', load: [0, 0, 0], landings: [],
    repo: { branch: 'main', commit: 'abc', subject: payload, time: Date.now(), ahead: null, changes: 0 },
    runs: [run], triage: { engines: 1, activeEngines: 0, landed: 0, firstTryRate: null, needsYou: 0, items: [] },
  };
  const source = stripTypeScriptTypes(readFileSync(join(here, 'app.ts'), 'utf8'), { mode: 'strip' }).replaceAll('import.meta.url', "'http://localhost/app.js'");
  runInNewContext(source, {
    document, URL, JSON, Date, setInterval: () => 0, clearInterval() {}, location: { reload() {} },
    fetch: async () => ({ ok: true, json: async () => status }),
  });
  await new Promise(resolve => setImmediate(resolve));
  const page = text(main);
  assert.ok(page.includes(payload));
  assert.ok(!tags(main).includes('img'));
});

test('unit: identity is Maxxing or other only when explicit, never by similar names', () => {
  assert.equal(identityOf({ identity: 'maxxing' }), 'maxxing');
  assert.equal(identityOf({ identity: 'other' }), 'other');
  for (const value of ['maxxing-like', 'Maxxing', ' maxxing ', 'my-maxxing', '', 7, null, undefined, {}]) assert.equal(identityOf({ identity: value }), 'unknown');
  assert.equal(identityOf({ target: { git: 'maxxing.git' } }), 'unknown');
  assert.equal(identityOf(null), 'unknown');
});

test('browser: Today separates Maxxing work, judges each project and keeps quiet and unknown days honest', async () => {
  const now = Date.now();
  const midnight = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate()).getTime();
  const row = (id: string, verification: string, landing: string, ts: number) => ({ id, goalId: id, ts, verification, landing, attempted: true, commit: 'abcdef123456' });
  const base = (id: string, name: string, identity: string | undefined, extra: Record<string, unknown> = {}) => ({
    id, name, identity, error: null, notices: [], landings: [], escalations: [], approvals: [], needsYou: [], goals: [],
    engine: { state: 'idle', paused: null, draining: null, active: null, providers: [], events: [] },
    stats: { landed: 0, firstTry: 0, firstTryKnown: 0, firstTryRate: null, failures: [] },
    evidence: { rows: [] }, ...extra,
  });
  const readiness = (kind: string, count = 1) => ({ readiness: [{ kind, count }], recommendation: { kind: 'none', reason: '' }, items: [] });
  const runs = [
    base('self', 'self-target', 'maxxing', {
      evidence: { rows: [row('landed-self', 'verified', 'landed', midnight + 1000), row('failed-self', 'rejected', 'none', midnight + 2000), row('old', 'verified', 'landed', midnight - 86400000)] },
      planning: { ...readiness('runnable'), items: [
        { id: 'p1', origin: 'engine', disposition: 'admitted', direction: { state: 'advances', text: 'Advances hill six' }, flags: [], evidence: [] },
        { id: 'p2', origin: 'human', disposition: 'queued', direction: { state: 'unknown', text: '' }, flags: [], evidence: [] },
      ] },
    }),
    base('lookalike', 'maxxing-lookalike', 'unknown', { planning: readiness('needs-human', 2) }),
    base('busy', 'busy-project', 'other', {
      planning: { readiness: [{ kind: 'exhausted', count: 0 }], recommendation: { kind: 'supply-hills', reason: 'no hills are declared' }, items: [] },
    }),
    base('quiet', 'quiet-project', 'other', { planning: { readiness: [], recommendation: { kind: 'none', reason: '' }, items: [] } }),
    base('blocked', 'blocked-project', 'other', { needsYou: [{ goalId: 'g' }], planning: readiness('runnable') }),
    base('broken', 'broken-project', undefined, { error: 'Unavailable' }),
  ];
  const status = {
    host: 'host', time: now, generatedAt: '', serverId: 'one', load: [0, 0, 0], landings: [],
    repo: { branch: 'main', commit: 'abc', subject: 's', time: now, ahead: null, changes: 0 },
    runs, triage: { engines: 6, activeEngines: 0, landed: 1, firstTryRate: null, needsYou: 1, items: [] },
  };
  const shell = bootShell('#/today', { current: status });
  await shell.settle();
  const main = shell.main;
  const tags = shell.all().map(node => node.tag);
  const hrefs = shell.all().map(node => node.getAttribute('href') ?? '');
  const page = shell.text(main).replace(/\s+/g, ' ');
  assert.match(page, /6 projects managed/);
  assert.match(page, /At least 1 verified change/);
  assert.match(page, /Maxxing improving itself/);
  assert.match(page, /Proposed by Maxxing itself: 1\. Directed by a human: 1\./);
  assert.match(page, /Admitted 1, attempted 2, verified and delivered 1 today/);
  assert.match(page, /1 change failed verification today and did not land/);
  assert.match(page, /Runnable work is queued/);
  assert.match(page, /Admit or reject 2 held proposals/);
  assert.match(page, /Direction gap: no hills are declared/);
  assert.match(page, /Decide on 1 item/);
  assert.match(page, /Quiet today/);
  assert.match(page, /Identity unknown/);
  assert.match(page, /could not be matched to Maxxing or to another project/);
  assert.match(page, /Unavailable, so nothing can be judged/);
  assert.ok(hrefs.includes('#/history/today/changes'));
  assert.ok(hrefs.includes('#/history/today/projects'));
  assert.ok(hrefs.includes('#/history/today/decisions'));
  assert.ok(hrefs.some(href => /^#\/history\/today\/self\/[^/]+$/.test(href)));
  assert.ok(!hrefs.includes('#/history/today/self'));
  assert.ok(!tags.some(tag => tag === 'button' || tag === 'form' || tag === 'input'));
  const selfSection = page.slice(page.indexOf('Maxxing improving itself'), page.indexOf('Other project work'));
  assert.doesNotMatch(selfSection, /maxxing-lookalike|busy-project/);
});

test('unit: dashboard cards show hill progress and activity filters hide projects', async () => {
  class Node {
    tag = ''; className = ''; id = ''; title = ''; textContent = ''; children: Node[] = []; attributes = new Map<string, string>();
    style: Record<string, string> = {}; listeners: Array<() => void> = [];
    append(...nodes: Node[]) { this.children.push(...nodes); }
    replaceChildren(...nodes: Node[]) { this.children = nodes; }
    addEventListener(_name: string, fn: () => void) { this.listeners.push(fn); }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    hasAttribute(name: string) { return this.attributes.has(name); }
    removeAttribute(name: string) { this.attributes.delete(name); }
  }
  const all = (node: Node): Node[] => [node, ...node.children.flatMap(all)];
  const text = (node: Node): string => all(node).map(item => item.textContent).join(' | ');
  const main = new Node();
  const drawer = new Node();
  const document = {
    hidden: false,
    querySelector: (selector: string) => selector === 'main' ? main : selector === '#drawer' ? drawer : null,
    querySelectorAll: () => [],
    createElement: (tag: string) => Object.assign(new Node(), { tag }),
    createTextNode: (value: string) => Object.assign(new Node(), { tag: '#text', textContent: value }),
    addEventListener() {},
  };
  const goal = (id: string, state: string) => ({ id, title: id, state, failures: 0, commit: null, reason: null, revised: false, dismissed: false, retryRequested: false });
  const run = (id: string, state: string, goals: unknown[], active: unknown = null) => ({
    id, name: id, error: null, notices: [], landings: [], escalations: [], approvals: [], needsYou: [], goals,
    engine: { state, paused: null, draining: null, active, providers: [], events: [] },
    stats: { landed: 0, firstTry: 0, firstTryKnown: 0, firstTryRate: null, failures: [], phaseDurations: [] },
  });
  const working = { goalId: 'g2', phase: 'checking', attemptNumber: 1, strategy: 'direct', provider: 'p', model: '', startedAt: null };
  const status = {
    host: 'host', time: Date.now(), generatedAt: '', serverId: 'one', load: [0, 0, 0], landings: [],
    repo: { branch: 'main', commit: 'abc', subject: 's', time: Date.now(), ahead: null, changes: 0 },
    runs: [
      run('busy-project', 'active', [goal('g1', 'landed'), goal('g2', 'ready')], working),
      run('quiet-project', 'idle', [goal('g3', 'landed'), goal('g4', 'landed')]),
    ],
    triage: { engines: 2, activeEngines: 1, landed: 3, firstTryRate: null, needsYou: 0, items: [] },
  };
  const source = stripTypeScriptTypes(readFileSync(join(here, 'app.ts'), 'utf8'), { mode: 'strip' }).replaceAll('import.meta.url', "'http://localhost/app.js'");
  runInNewContext(source, {
    document, URL, JSON, Date, setInterval: () => 0, clearInterval() {}, location: { reload() {} },
    fetch: async () => ({ ok: true, json: async () => status }),
  });
  await new Promise(resolve => setImmediate(resolve));
  let page = text(main);
  assert.ok(page.includes('Hill progress: 1/2 goals landed (50%)'));
  assert.ok(page.includes('Hill progress: 2/2 goals landed (100%)'));
  assert.ok(page.includes('busy-project') && page.includes('quiet-project'));
  const choose = (value: string) => all(main).find(node => node.getAttribute('data-filter') === value)!.listeners[0]();
  choose('active');
  page = text(main);
  assert.ok(page.includes('busy-project') && !page.includes('quiet-project'));
  choose('idle');
  page = text(main);
  assert.ok(!page.includes('busy-project') && page.includes('quiet-project'));
  choose('attention');
  assert.ok(text(main).includes('No projects match this filter.'));
});

test('unit: phase durations aggregate count avg max and total per phase', () => {
  const event = (ts: number, kind: string, summary = ''): EngineEvent =>
    ({ ts, kind, goalId: 'g', attemptId: 'a1', strategy: null, outcome: null, category: null, firstTry: null, commit: null, summary });
  assert.deepEqual(phaseDurations([]), []);
  assert.deepEqual(phaseDurations([
    event(1000, 'attempt.phase', 'Attempt phase: building'),
    event(1400, 'attempt.phase', 'Attempt phase: checking'),
    event(1600, 'attempt.phase', 'Attempt phase: building'),
    event(2600, 'attempt.phase', 'Attempt phase: checking'),
    event(2700, 'attempt.succeeded'),
  ]), [
    { phase: 'building', count: 2, avgMs: 700, maxMs: 1000, totalMs: 1400 },
    { phase: 'checking', count: 2, avgMs: 150, maxMs: 200, totalMs: 300 },
  ]);
});

test('unit: inference usage events are summarized with unknown tokens and malformed payloads are ignored', async () => {
  const state = mkdtempSync(join(tmpdir(), 'maxxing-usage-'));
  const row = (inference: unknown, kind = 'inference.usage') =>
    JSON.stringify({ version: 1, ts: new Date().toISOString(), kind, summary: 'Inference call', inference });
  const usage = (inputTokens: number | null, outputTokens: number | null, extra: Record<string, unknown> = {}) =>
    ({ inputTokens, cachedInputTokens: null, outputTokens, ...extra });
  writeFileSync(join(state, 'events.jsonl'), [
    row({ provider: 'codex', model: 'sol', latencyMs: 120, usage: usage(10, 5) }),
    row({ provider: 'claude', model: 'opus', latencyMs: 80.4, usage: usage(null, 7),
      fallback: { fromProvider: 'codex', fromModel: 'sol', toProvider: 'claude', toModel: 'opus', reason: 'quota' } }),
    row({ provider: 'codex', model: 'sol', latencyMs: 1, usage: usage(1, 1, { reasoningTokens: -1 }) }),
    row({ provider: 'codex', model: 'sol', latencyMs: 1, usage: usage(1, 1, { reasoningTokens: '3' }) }),
    row({ provider: 'codex', model: 'sol', latencyMs: 1, usage: usage(1, 1, { reasoningTokens: 1.5 }) }),
    row({ provider: 'codex', model: 'sol', latencyMs: 1, usage: usage(1, 1, { reasoningTokens: 4, cachedInputTokens: 2 }) }),
    row({ provider: 'codex', model: 'sol', latencyMs: 1, usage: usage(-1, 5) }),
    row({ provider: 'bad provider!', model: 'sol', latencyMs: 1, usage: usage(1, 1) }),
    row({ provider: 'codex', model: 'sol', latencyMs: 1, usage: 'nope' }),
    row(null),
    '{"kind":"inference.usage","inference":',
  ].join('\n') + '\n');
  try {
    assert.deepEqual(summarizeInference(await readEvents(state)), {
      calls: 3, tokensKnown: 2, tokensUnknown: 1, fallbacks: 1, inputTokens: 11, cachedInputTokens: 2, outputTokens: 13, reasoningTokens: 4,
      recent: [
        { provider: 'codex', model: 'sol', latencyMs: 120, inputTokens: 10, cachedInputTokens: null, outputTokens: 5, reasoningTokens: null, fallback: null },
        { provider: 'claude', model: 'opus', latencyMs: 80, inputTokens: null, cachedInputTokens: null, outputTokens: 7, reasoningTokens: null,
          fallback: { fromProvider: 'codex', fromModel: 'sol', toProvider: 'claude', toModel: 'opus', reason: 'quota' } },
        { provider: 'codex', model: 'sol', latencyMs: 1, inputTokens: 1, cachedInputTokens: 2, outputTokens: 1, reasoningTokens: 4, fallback: null },
      ],
    });
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test('unit: dashboard cards show first-try rework and top friction as text only', async () => {
  class Node {
    tag = ''; className = ''; id = ''; title = ''; textContent = ''; children: Node[] = []; attributes = new Map<string, string>();
    style: Record<string, string> = {};
    append(...nodes: Node[]) { this.children.push(...nodes); }
    replaceChildren(...nodes: Node[]) { this.children = nodes; }
    addEventListener() {}
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    hasAttribute(name: string) { return this.attributes.has(name); }
    removeAttribute(name: string) { this.attributes.delete(name); }
  }
  const all = (node: Node): Node[] => [node, ...node.children.flatMap(all)];
  const main = new Node();
  const drawer = new Node();
  const document = {
    hidden: false,
    querySelector: (selector: string) => selector === 'main' ? main : selector === '#drawer' ? drawer : null,
    querySelectorAll: () => [],
    createElement: (tag: string) => Object.assign(new Node(), { tag }),
    createTextNode: (value: string) => Object.assign(new Node(), { tag: '#text', textContent: value }),
    addEventListener() {},
  };
  const payload = '<img src=x onerror=alert(1)>';
  const run = (id: string, stats: unknown) => ({
    id, name: id, error: null, notices: [], landings: [], escalations: [], approvals: [], needsYou: [], goals: [],
    engine: { state: 'idle', paused: null, draining: null, active: null, providers: [], events: [] }, stats,
  });
  const status = {
    host: 'host', time: Date.now(), generatedAt: '', serverId: 'one', load: [0, 0, 0], landings: [],
    repo: { branch: 'main', commit: 'abc', subject: 's', time: Date.now(), ahead: null, changes: 0 },
    runs: [
      run('busy', { landed: 3, firstTry: 2, firstTryKnown: 3, firstTryRate: 2 / 3, failures: [
        { category: 'patch-failed', count: 4 }, { category: payload, count: 3 }, { category: 'check-failed', count: 2 }, { category: 'extra', count: 1 },
      ], phaseDurations: [{ phase: 'building', count: 2, avgMs: 700, maxMs: 1000, totalMs: 1400 }] }),
      run('fresh', { landed: 0, firstTry: 0, firstTryKnown: 0, firstTryRate: null, failures: [], phaseDurations: [] }),
    ],
    triage: { engines: 2, activeEngines: 0, landed: 3, firstTryRate: null, needsYou: 0, items: [] },
  };
  const source = stripTypeScriptTypes(readFileSync(join(here, 'app.ts'), 'utf8'), { mode: 'strip' }).replaceAll('import.meta.url', "'http://localhost/app.js'");
  runInNewContext(source, {
    document, URL, JSON, Date, setInterval: () => 0, clearInterval() {}, location: { reload() {} },
    fetch: async () => ({ ok: true, json: async () => status }),
  });
  await new Promise(resolve => setImmediate(resolve));
  const lines = all(main).filter(node => node.className.includes('friction-summary')).map(node => node.textContent);
  assert.deepEqual(lines, [
    'First-try: 2/3 (67%), rework: 1',
    `Top friction: patch-failed (4), ${payload} (3), check-failed (2)`,
  ]);
  assert.ok(!all(main).some(node => node.tag === 'img'));
  const phaseLines = all(main).filter(node => node.className.includes('phase-duration')).map(node => node.textContent);
  assert.deepEqual(phaseLines, [
    'building: n=2, avg 700ms, max 1.0s, total 1.4s',
    'No phase timing data yet.',
  ]);
});

// Steering and Markdown goals live in a disposable .maxxing directory next to the fixture state.
type Plain = Pick<Fixture, 'root' | 'target'>;

// Mission fixtures need no Git: a disposable root, state directory and queue manifest.
function plain(manifest: unknown = { goals: [{ id: 'example', title: 'Example' }] }): Plain {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-dashboard-'));
  const state = join(root, 'state');
  const path = join(root, 'queue.json');
  mkdirSync(state);
  writeFileSync(path, JSON.stringify(manifest));
  return { root, target: { store: join(root, 'target.git'), state, manifest: path } };
}

function steer(item: Plain, files: Record<string, string>, goals: Record<string, string> = {}): string {
  const steering = join(item.root, '.maxxing');
  mkdirSync(join(steering, 'goals'), { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(steering, name), body);
  for (const [name, body] of Object.entries(goals)) writeFileSync(join(steering, 'goals', name), body);
  item.target.manifest = join(steering, 'goals');
  return steering;
}

const goalFile = (id: string, hill: string, extra = '') => `---\nid: ${id}\ntitle: Goal ${id}\nhill: ${hill}\nmetric: Outcome of ${id}\n${extra}---\nSECRET-BODY-${id} /Users/someone/private\n`;

test('unit: mission keeps two targets with identical goal ids separate and projects ambition and hills', async () => {
  const first = plain();
  const second = plain();
  try {
    steer(first, { 'ambition.md': '# Ambition\n\nShip alpha.\n', 'hills.md': '# Hills\n\n## Fast Feedback\n\nChecks under 2s.\n\n## Docs\n\nExplain.\n' },
      { 'same.md': goalFile('same', 'Docs'), 'other.md': goalFile('other', 'Missing Hill') });
    steer(second, { 'ambition.md': 'Ship beta.', 'hills.md': '## Docs\n' }, { 'same.md': goalFile('same', 'Fast Feedback') });
    const a = await collectMission(first.target, 'alpha', new Map([['same', Date.now() - 1000]]));
    const b = await collectMission(second.target, 'beta');
    const status = { a, b };
    assert.equal(a.targetId, 'alpha');
    assert.equal(b.targetId, 'beta');
    assert.match(a.ambition.text ?? '', /Ship alpha\./);
    assert.deepEqual(a.hills.map(hill => [hill.id, hill.ordinal, hill.section]), [['fast-feedback', 1, 'Checks under 2s.'], ['docs', 2, 'Explain.']]);
    const sameA = a.goals.find(goal => goal.id === 'same')!;
    const sameB = b.goals.find(goal => goal.id === 'same')!;
    assert.notEqual(sameA.key, sameB.key);
    assert.deepEqual([sameA.key, sameA.state, sameA.hill.state, sameA.hill.key, sameA.expectedOutcome], ['alpha:same', 'landed', 'linked', 'alpha:docs', 'Outcome of same']);
    assert.deepEqual([sameB.key, sameB.state, sameB.hill.state], ['beta:same', 'ready', 'unresolved']);
    const unresolved = a.goals.find(goal => goal.id === 'other')!;
    assert.deepEqual([unresolved.hill.state, unresolved.hill.key, unresolved.hill.id], ['unresolved', null, null]);
    assert.ok(a.unknowns.some(line => /hill label/.test(line)));
    assert.ok(sameA.occurredAt !== null && sameA.observedAt >= sameA.occurredAt);
    assert.equal(a.sources.find(source => source.name === 'proposals.json')?.state, 'absent');
    assert.equal(a.sources.find(source => source.name === 'verification')?.state, 'unknown');
    assert.doesNotMatch(JSON.stringify(status), /SECRET-BODY|\/Users\/|maxxing-dashboard-/);
  } finally {
    clean(first, second);
  }
});

test('unit: mission reports missing, oversize, symlinked and malformed steering as unknowns without writing', async () => {
  const item = plain();
  try {
    const mission = () => collectMission(item.target, 'target');
    let run = await mission();
    assert.equal(run.ambition.state, 'absent');
    assert.equal(run.ambition.text, null);
    assert.equal(run.goals[0].id, 'example');
    assert.equal(run.goals[0].hill.state, 'none');
    assert.ok(run.unknowns.some(line => /ambition\.md is absent/.test(line)));

    const steering = steer(item, { 'ambition.md': '', 'hills.md': 'no headings here\n' }, { 'g.md': goalFile('g', 'x') });
    item.target.manifest = join(steering, 'goals');
    run = await mission();
    assert.equal(run.sources.find(source => source.name === 'ambition.md')?.state, 'empty');
    assert.equal(run.sources.find(source => source.name === 'hills.md')?.state, 'malformed');
    assert.deepEqual(run.hills, []);
    assert.equal(run.goals[0].hill.state, 'unresolved');

    writeFileSync(join(steering, 'ambition.md'), 'x'.repeat(70 * 1024));
    writeFileSync(join(steering, 'hills.md'), '## Real\n');
    run = await mission();
    assert.equal(run.ambition.state, 'oversize');
    assert.equal(run.ambition.text, null);

    const outside = join(item.root, 'outside.md');
    writeFileSync(outside, 'Leaked ambition');
    rmSync(join(steering, 'ambition.md'));
    symlinkSync(outside, join(steering, 'ambition.md'));
    const before = readFileSync(join(steering, 'hills.md'), 'utf8');
    run = await mission();
    assert.equal(run.ambition.state, 'symlink');
    assert.doesNotMatch(JSON.stringify(run), /Leaked/);
    assert.equal(readFileSync(join(steering, 'hills.md'), 'utf8'), before);
    assert.deepEqual(readdirSync(item.target.state), []);

    write(item, 'proposals.json', '{ broken');
    write(item, 'admitted.json', []);
    run = await mission();
    assert.equal(run.sources.find(source => source.name === 'proposals.json')?.state, 'malformed');
    assert.equal(run.sources.find(source => source.name === 'admitted.json')?.state, 'empty');
    assert.equal(run.sources.find(source => source.name === 'admitted.json')?.records, 0);
  } finally {
    clean(item);
  }
});

test('unit: mission works for old manifests without steering and bounds long text', async () => {
  const item = plain({ goals: [{ id: 'old', title: 'Old goal' }] });
  try {
    const run = await collectMission(item.target, 'target');
    assert.deepEqual(run.goals.map(goal => [goal.key, goal.expectedOutcome, goal.hill.state]), [['target:old', null, 'none']]);
    assert.deepEqual(run.hills, []);
    steer(item, { 'ambition.md': `${Array.from({ length: 200 }, (_, index) => `Line ${index} of the ambition.`).join('\n')}\n` });
    const again = await collectMission(item.target, 'target');
    assert.equal(again.ambition.truncated, true);
    assert.ok((again.ambition.text ?? '').length <= 4000);
  } finally {
    clean(item);
  }
});

const contractA = 'a'.repeat(64);
const contractB = 'b'.repeat(64);
const full1 = '1'.repeat(40);
const full2 = '2'.repeat(40);
const evt = (ts: number, kind: string, attemptId: string, extra: Partial<EngineEvent> = {}): EngineEvent => ({
  ts, kind, goalId: 'g', attemptId, strategy: null, outcome: null, category: null, firstTry: null, commit: null, summary: '',
  contractHash: contractA, ...extra,
});
const verifiedRun = (attempt: string, base: number, extra: Partial<EngineEvent> = {}): EngineEvent[] => [
  evt(base, 'attempt.started', attempt),
  evt(base + 1, 'check.finished', attempt, { outcome: 'passed' }),
  evt(base + 2, 'review.finished', attempt, { outcome: 'approved' }),
  evt(base + 3, 'health.finished', attempt, { outcome: 'passed' }),
  evt(base + 4, 'goal.landed', attempt, { commit: full2, ...extra }),
];
const rawLanding = (full: string, time: number, reversal: { commit: string; time: number } | null = null) =>
  ({ commit: full.slice(0, 7), full, goal: 'g', time, subject: 'Land g', contractHash: contractA, firstTry: null, reversal }) as never;

test('unit: evidence keeps a failed retry apart from the verified, landed attempt', () => {
  const events = [
    evt(1, 'attempt.started', 'a1'), evt(2, 'check.finished', 'a1', { outcome: 'failed' }),
    evt(3, 'attempt.failed', 'a1', { category: 'check-failed' }), ...verifiedRun('a2', 10),
  ];
  const landing = rawLanding(full2, 20);
  const evidence = buildEvidence(events, false, [landing], new Map([['g', landing]]));
  const byAttempt = new Map(evidence.rows.map(row => [row.attemptId, row]));
  assert.equal(byAttempt.get('a1')?.verification, 'rejected');
  assert.equal(byAttempt.get('a1')?.landing, 'none');
  assert.equal(byAttempt.get('a1')?.records.find(item => item.kind === 'failure')?.category, 'check-failed');
  const second = byAttempt.get('a2')!;
  assert.deepEqual([second.verification, second.landing, second.current], ['verified', 'landed', true]);
  assert.deepEqual(second.records.map(item => item.kind).sort(), ['attempt', 'check', 'health', 'landing', 'review']);
  assert.ok(second.records.every(item => /^[a-z]+-[a-f0-9]{12}$/.test(item.id)));
  assert.deepEqual(evidence.counts, { attempted: 2, verified: 1, landed: 1, rolledBack: 0 });
});

test('unit: evidence ignores a wrong-contract review and marks missing health unknown', () => {
  const events = [
    evt(1, 'attempt.started', 'w'), evt(2, 'check.finished', 'w', { outcome: 'passed' }),
    evt(3, 'review.finished', 'w', { outcome: 'approved', contractHash: contractB }), evt(4, 'health.finished', 'w', { outcome: 'passed' }),
    evt(10, 'attempt.started', 'h'), evt(11, 'check.finished', 'h', { outcome: 'passed' }), evt(12, 'review.finished', 'h', { outcome: 'approved' }),
  ];
  const evidence = buildEvidence(events, false, [], new Map());
  const wrong = evidence.rows.find(row => row.attemptId === 'w')!;
  const noHealth = evidence.rows.find(row => row.attemptId === 'h')!;
  assert.equal(wrong.verification, 'unknown');
  assert.ok(wrong.gaps.includes('Matching independent review is unknown'));
  assert.equal(noHealth.verification, 'unknown');
  assert.ok(noHealth.gaps.includes('Fresh health is unknown'));
  assert.equal(evidence.counts.verified, 0);
});

test('unit: evidence marks truncated history unknown and keeps a bare Git landing as history only', () => {
  const orphan = [evt(5, 'check.finished', 'old', { outcome: 'passed' })];
  const landing = rawLanding(full1, 3);
  const evidence = buildEvidence(orphan, true, [landing], new Map([['g', landing]]));
  assert.equal(evidence.truncated, true);
  assert.ok(evidence.unknowns.some(item => /truncated/.test(item)));
  const old = evidence.rows.find(row => row.attemptId === 'old')!;
  assert.equal(old.attempted, false);
  assert.equal(old.verification, 'unknown');
  assert.ok(old.gaps.some(item => /truncated/.test(item)));
  const bare = evidence.rows.find(row => row.attemptId === null)!;
  assert.deepEqual([bare.verification, bare.attempted, bare.landing], ['unknown', false, 'landed']);
  assert.deepEqual(evidence.counts, { attempted: 0, verified: 0, landed: 1, rolledBack: 0 });
});

type PlanArgs = Partial<Parameters<typeof buildPlanning>[0]>;
const NOW = Date.parse('2026-01-10T00:00:00Z');
const missionOf = (hillsState = 'present', ambition = 'present') => ({
  ambition: { state: ambition, text: 'Ship', truncated: false },
  hills: [{ id: 'docs', title: 'Docs' }],
  sources: [{ name: 'hills.md', state: hillsState }],
}) as never;
const planGoal = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
  loaded: { goal: { id, title: id, ...extra }, origin: extra.origin ?? 'queue' }, status: { id, title: id, state, dismissed: false },
});
function plan(goals: ReturnType<typeof planGoal>[], extra: PlanArgs = {}) {
  return buildPlanning({
    now: NOW, loaded: goals.map(goal => goal.loaded) as never, goals: goals.map(goal => goal.status) as never, proposals: [],
    events: [], planner: null, engine: { state: 'idle', paused: null, active: null }, mission: missionOf(), ...extra,
  });
}
const planEvent = (kind: string, extra: Record<string, unknown> = {}) => ({ kind, ts: NOW - 1000, goalId: null, category: null, provenance: null, ...extra }) as never;
const prov = (proposalId: string, extra: Record<string, unknown> = {}) => ({
  proposalId, plannerPass: 'pass-1', hill: 'Docs', whyNow: 'Docs lag behind', decidedAt: NOW - 500, identity: null, ...extra,
});
const kinds = (result: ReturnType<typeof plan>) => result.readiness.map(item => item.kind);

test('unit: planning separates human, engine and unknown origins without trusting file names', () => {
  const result = plan([
    planGoal('human-goal', 'ready', { hill: 'Docs' }),
    planGoal('engine-goal', 'ready', { hill: 'Docs', origin: 'admitted' }),
    planGoal('mystery-goal', 'ready', { origin: 'admitted' }),
    planGoal('planner-looking.md', 'ready'),
  ], { events: [planEvent('proposal.admitted', { provenance: prov('engine-goal') })] });
  const origin = (id: string) => result.items.find(item => item.id === id)!;
  assert.equal(origin('human-goal').origin, 'human');
  assert.equal(origin('planner-looking.md').origin, 'human');
  assert.equal(origin('engine-goal').origin, 'engine');
  assert.equal(origin('engine-goal').direction.state, 'advances');
  assert.match(origin('engine-goal').direction.text, /Docs lag behind/);
  assert.equal(origin('engine-goal').evidence[0].kind, 'proposal.admitted');
  assert.equal(origin('mystery-goal').origin, 'unknown');
  assert.deepEqual(origin('mystery-goal').flags, ['no-rationale']);
  assert.equal(origin('mystery-goal').direction.state, 'unknown');
  assert.equal(origin('human-goal').flags.includes('no-rationale'), false);
});

test('unit: current proposal holds survive the item cap without counting duplicates or completed work', () => {
  const held = {id:'oversize',reason:'needs-human',detail:'source files including context exceed 65536 bytes after test excerpts'};
  const result = plan(Array.from({length:60},(_,i)=>planGoal('done-'+i,'landed')), {
    proposals:[held,held,{...held,id:'done-1'},{...held,id:'other',detail:held.detail+' private'}],
  });
  assert.ok(result.omitted>0);
  assert.deepEqual(result.proposalHolds,{total:2,sourceLimit:1});
});

test('unit: planning reports a runnable goal alongside a hold and shows only safe fields', () => {
  const proposals = [{ id: 'held-1', reason: 'needs-human', title: 'Tidy docs', hill: 'Docs', whyNow: 'Because', detail: 'Wait', blob: 'SECRET-BLOB', body: 'SECRET-BODY' }];
  const result = plan([planGoal('r1', 'ready')], { proposals, events: [planEvent('proposal.held', { provenance: prov('held-1') })] });
  assert.deepEqual(kinds(result), ['runnable', 'needs-human']);
  assert.equal(result.recommendation.kind, 'none');
  const held = result.items.find(item => item.id === 'held-1')!;
  assert.deepEqual([held.disposition, held.origin, held.hillState], ['held', 'engine', 'linked']);
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
});

test('unit: planning keeps empty queues, outages and stale records from implying a request for work', () => {
  const active = plan([], { engine: { state: 'active', paused: null, active: { live: true, goalId: 'planner' } } as never });
  assert.deepEqual(kinds(active), ['planning-active']);
  assert.equal(active.recommendation.kind, 'none');
  const retry = plan([planGoal('pending','ready')], { events: [planEvent('plan.skipped', { category:'retry-pending' })] });
  assert.ok(kinds(retry).includes('cooldown') && !kinds(retry).includes('needs-human'));
  const limited = plan([planGoal('limited','ready')], { events: [planEvent('plan.skipped', { category:'budget-exhausted' })] });
  assert.ok(kinds(limited).includes('cooldown') && !kinds(limited).includes('needs-human'));
  const exhaustedState = { planner: { finishedAt: NOW, emptyPasses: 3 } };
  const outage = plan([], { engine: { state: 'error', paused: null, active: null }, ...exhaustedState });
  assert.equal(outage.health, 'outage');
  assert.ok(kinds(outage).includes('unknown'));
  assert.equal(outage.recommendation.kind, 'none');
  const stale = plan([], { events: [planEvent('plan.skipped', { ts: NOW - 10 * 86400000, category: 'cooldown' })] });
  assert.equal(stale.health, 'stale');
  assert.deepEqual(kinds(stale), ['unknown']);
  assert.equal(stale.recommendation.kind, 'none');
  const unknown = plan([], { events: undefined });
  assert.deepEqual([unknown.health, kinds(unknown), unknown.recommendation.kind], ['unknown', ['unknown'], 'none']);
  assert.equal(plan([], { engine: { state: 'idle', paused: { at: 1, reason: null }, active: null } }).readiness.some(item => item.kind === 'paused'), true);
});

test('unit: planning distinguishes cooldown, exhausted direction and demonstrated gaps', () => {
  const cooldown = plan([], { events: [planEvent('plan.skipped', { category: 'cooldown' })] });
  assert.deepEqual(kinds(cooldown), ['cooldown']);
  assert.equal(cooldown.recommendation.kind, 'none');
  const exhausted = plan([], { events: [planEvent('plan.skipped', { category: 'empty-pass-limit' })] });
  assert.deepEqual(kinds(exhausted), ['exhausted']);
  assert.equal(exhausted.recommendation.kind, 'supply-goals');
  const stillRunnable = plan([planGoal('r', 'ready')], { events: [planEvent('plan.skipped', { category: 'empty-pass-limit' })] });
  assert.equal(stillRunnable.recommendation.kind, 'none');
  assert.equal(plan([], { mission: missionOf('absent') }).recommendation.kind, 'supply-hills');
  assert.equal(plan([], { mission: missionOf('present', 'absent') }).recommendation.kind, 'supply-ambition');
  assert.equal(plan([planGoal('r', 'ready')]).recommendation.kind, 'none');
});

test('unit: planning flags conflicts, obsolete proposals, blocked dependencies and missing steering', () => {
  const proposals = [{ id: 'live' }, { id: 'done' }, { id: 'twin' }, { id: 'twin' }, { id: 'bad id!' }];
  const result = plan([
    planGoal('live', 'ready'), planGoal('done', 'landed'),
    planGoal('base', 'ready'), planGoal('child', 'waiting', { dependsOn: ['base'] }),
  ], { proposals });
  const flags = (id: string) => result.items.filter(item => item.id === id).map(item => item.flags);
  assert.deepEqual(flags('live')[1], ['conflict']);
  assert.deepEqual(flags('done')[1], ['obsolete']);
  assert.deepEqual(flags('twin').map(list => list.includes('conflict')), [false, true]);
  assert.equal(result.items.some(item => item.id.includes('!')), false);
  assert.deepEqual(flags('child')[0], ['blocked-dependency']);
  assert.deepEqual(kinds(result), ['runnable', 'dependency-blocked']);
  const unsteered = plan([planGoal('g', 'ready', { hill: 'Docs' })], { mission: missionOf('absent') });
  assert.deepEqual([unsteered.items[0].flags, unsteered.items[0].direction.state, unsteered.items[0].hillState], [['missing-steering'], 'unknown', 'unresolved']);
});

test('unit: planning bounds its items and keeps record text inert and blob-free', () => {
  const many = plan([], { proposals: Array.from({ length: 60 }, (_, index) => ({ id: `p${index}`, whyNow: 'x'.repeat(1000) })) });
  assert.equal(many.items.length, 50);
  assert.equal(many.omitted, 10);
  assert.ok(many.items.every(item => (item.rationale ?? '').length <= 160));
  const held = plan([], {
    proposals: [{ id: 'p1', reason: 'needs-human', title: 'Tidy <b>docs</b>', hill: 'Docs', blob: 'SECRET-BLOB' }],
    events: [planEvent('proposal.held', { provenance: prov('p1') })],
  });
  assert.equal(held.items.find(entry => entry.id === 'p1')?.origin, 'engine');
  assert.ok(held.readiness.some(entry => entry.kind === 'needs-human'));
  assert.doesNotMatch(JSON.stringify(held), /SECRET-BLOB/);
});

test('unit: evidence retains a rolled-back landing for History and counts only the re-landing as current', () => {
  const events = [...verifiedRun('a1', 1, { commit: full1 }), ...verifiedRun('a2', 20, { commit: full2 })];
  const first = rawLanding(full1, 6, { commit: 'c'.repeat(40), time: 8 });
  const second = rawLanding(full2, 25);
  const evidence = buildEvidence(events, false, [second, first], new Map([['g', second]]));
  const rolled = evidence.rows.find(row => row.attemptId === 'a1')!;
  const again = evidence.rows.find(row => row.attemptId === 'a2')!;
  assert.deepEqual([rolled.landing, rolled.current], ['rolled-back', false]);
  assert.ok(rolled.records.some(item => item.kind === 'reversal' && item.commit === 'c'.repeat(12)));
  assert.deepEqual([again.landing, again.current, again.verification], ['landed', true, 'verified']);
  assert.deepEqual(evidence.counts, { attempted: 2, verified: 1, landed: 1, rolledBack: 1 });
});

// FIXTURE ONLY: these previews exist solely in this harness and are never imported by dashboard code, so they cannot act as a live fallback.
const FIXTURE_ONLY = 'FIXTURE ONLY preview';
type Preview = 'active' | 'blocked' | 'empty' | 'completed' | 'stale';
function previewStatus(kind: Preview): Record<string, unknown> {
  const time = Date.now();
  const goal = (id: string, state: string) => ({ id, title: `${FIXTURE_ONLY} goal ${id}`, state, failures: 0, commit: null, reason: null, revised: false, dismissed: false, retryRequested: false });
  const engineState = kind === 'active' ? 'active' : kind === 'stale' ? 'stale' : 'idle';
  const run = (id: string) => ({
    id, name: `${FIXTURE_ONLY} ${id}`, error: null, notices: [], landings: [], escalations: [], approvals: [], needsYou: [],
    goals: [goal('g1', kind === 'completed' ? 'landed' : 'open'), goal('g2', kind === 'completed' ? 'landed' : 'open')],
    engine: { state: engineState, paused: null, draining: null, active: kind === 'active' ? { goalId: 'g1', phase: 'checking' } : null, providers: [], events: [] },
    stats: { landed: 0, firstTry: 0, firstTryKnown: 0, firstTryRate: null, failures: [] },
  });
  const items = kind === 'blocked' ? [{ target: 'alpha', goalId: 'g1', title: 'Held', reason: 'Needs a decision', kind: 'hold', updatedAt: time }] : [];
  const landings = kind === 'empty' ? [] : [
    { commit: 'aaaaaaaaaaaa', goal: 'g1', subject: `${FIXTURE_ONLY} first`, time, firstTry: true },
    { commit: 'bbbbbbbbbbbb', goal: 'g2', subject: `${FIXTURE_ONLY} second`, time, firstTry: false },
  ];
  return {
    host: 'fixture-host', time, generatedAt: '', serverId: 'one', load: [0, 0, 0], landings,
    repo: { branch: 'main', commit: 'abc', subject: FIXTURE_ONLY, time, ahead: null, changes: 0 },
    runs: kind === 'empty' ? [] : [run('alpha'), run('beta')],
    triage: { engines: 2, activeEngines: kind === 'active' ? 1 : 0, landed: kind === 'completed' ? 4 : 0, firstTryRate: null, needsYou: items.length, items },
  };
}

class ShellNode {
  tag = ''; className = ''; id = ''; title = ''; textContent = ''; children: ShellNode[] = []; attributes = new Map<string, string>();
  style: Record<string, string> = {}; listeners = new Map<string, (() => void)[]>();
  append(...nodes: ShellNode[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: ShellNode[]) { this.children = nodes; }
  addEventListener(name: string, listener: () => void) { this.listeners.set(name, [...this.listeners.get(name) ?? [], listener]); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string) { this.attributes.delete(name); }
  hasAttribute(name: string) { return this.attributes.has(name); }
  click() { for (const listener of this.listeners.get('click') ?? []) listener(); }
}

class FakeStream {
  static all: FakeStream[] = [];
  listeners = new Map<string, ((event: { data: string }) => void)[]>();
  url = '';
  constructor(url?: unknown) { this.url = String(url ?? ''); FakeStream.all.push(this); }
  addEventListener(name: string, listener: (event: { data: string }) => void) { this.listeners.set(name, [...this.listeners.get(name) ?? [], listener]); }
  emit(name: string, data?: unknown) { for (const listener of this.listeners.get(name) ?? []) listener({ data: JSON.stringify(data) }); }
}

function bootShell(hash: string, source: { current: Record<string, unknown> | null }, options: { clock?: { t: number }; stream?: boolean; script?: string } = {}) {
  const clock = options.clock;
  const FakeDate = clock ? class extends Date {
    constructor(...args: unknown[]) { if (args.length) super(...args as [number]); else super(clock.t); }
    static now() { return clock.t; }
  } : Date;
  const visibility: (() => void)[] = [];
  const fetches = { count: 0, requests: [] as { url: string; method: string }[] };
  FakeStream.all = [];
  const main = new ShellNode();
  const drawer = new ShellNode();
  const win = { scrollY: 0, listeners: [] as (() => void)[], addEventListener(_: string, listener: () => void) { this.listeners.push(listener); }, scrollTo(_x: number, y: number) { this.scrollY = y; } };
  const location = { hash, reloads: 0, reload() { this.reloads++; } };
  const document = {
    hidden: false, activeElement: null as ShellNode | null,
    querySelector: (selector: string) => selector === 'main' ? main : selector === '#drawer' ? drawer : null,
    querySelectorAll: () => [],
    createElement: (tag: string) => {
      const node = Object.assign(new ShellNode(), { tag });
      (node as unknown as { focus(): void }).focus = () => { document.activeElement = node; };
      return node;
    },
    createTextNode: (value: string) => Object.assign(new ShellNode(), { tag: '#text', textContent: value }),
    addEventListener(name: string, listener: () => void) { if (name === 'visibilitychange') visibility.push(listener); },
  };
  const intervals: (() => void)[] = [];
  const text = (node: ShellNode): string => [node.textContent, ...node.children.map(text)].join(' ');
  const find = (key: string, node: ShellNode = main): ShellNode | undefined =>
    node.getAttribute('data-key') === key ? node : node.children.map(child => find(key, child)).find(Boolean);
  const all = (node: ShellNode = main): ShellNode[] => [node, ...node.children.flatMap(child => all(child))];
  const code = stripTypeScriptTypes(readFileSync(join(here, 'app.ts'), 'utf8'), { mode: 'strip' }).replaceAll('import.meta.url', JSON.stringify(options.script ?? 'http://localhost/app.js'));
  const settle = () => new Promise(resolve => setImmediate(resolve));
  runInNewContext(code, {
    document, window: win, location, URL, JSON, Date: FakeDate, setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; }, clearInterval() {},
    ...(options.stream ? { EventSource: FakeStream } : {}),
    fetch: async (url: unknown, init?: { method?: string }) => {
      fetches.count++;
      fetches.requests.push({ url: String(url), method: init?.method ?? 'GET' });
      if (!source.current) throw new Error('offline');
      return { ok: true, json: async () => source.current };
    },
  });
  const go = async (next: string) => {
    location.hash = next;
    for (const listener of win.listeners) listener();
    await settle();
  };
  const refresh = async () => { for (const fn of intervals) fn(); await settle(); };
  const resume = async () => { for (const fn of visibility) fn(); await settle(); };
  return { main, win, document, text, find, all, go, refresh, settle, resume, fetches, intervals, location };
}

test('browser: phone shell fixture previews show the five states with exactly three bottom destinations', async () => {
  const expected: Record<Preview, string> = { active: 'Work is in progress', blocked: 'Waiting for your judgment', empty: 'No projects are configured', completed: 'Every goal has landed', stale: 'stopped without finishing' };
  for (const kind of Object.keys(expected) as Preview[]) {
    const shell = bootShell('#/today', { current: previewStatus(kind) });
    await shell.settle();
    const page = shell.text(shell.main);
    assert.ok(page.includes(expected[kind]), kind);
    assert.equal(shell.main.className, 'phone');
    const nav = shell.all().find(node => node.tag === 'nav')!;
    assert.deepEqual(nav.children.map(node => node.children[0].textContent), ['Today', 'Projects', 'History']);
    assert.ok(nav.children.every(node => node.tag === 'a' && node.getAttribute('href')?.startsWith('#/')));
    assert.equal(shell.all().filter(node => node.tag === 'h1').length, 1);
  }
});

test('browser: phone shell never shows fixture previews as a live fallback', async () => {
  const shell = bootShell('#/today', { current: null });
  await shell.settle();
  await shell.refresh();
  assert.ok(!shell.text(shell.main).includes(FIXTURE_ONLY));
  assert.equal(shell.main.children.length, 0);
  const source = readFileSync(join(here, 'app.ts'), 'utf8') + readFileSync(join(here, 'index.html'), 'utf8');
  assert.ok(!source.includes(FIXTURE_ONLY));
});

test('browser: drill-down, Back, tab switches and live re-render restore per-view scroll, focus and selection', async () => {
  const source = { current: previewStatus('active') as Record<string, unknown> | null };
  const shell = bootShell('#/projects', source);
  await shell.settle();
  assert.equal(shell.document.activeElement, shell.find('title'));

  const row = shell.find('project:beta')!;
  shell.win.scrollY = 300;
  shell.document.activeElement = row;
  row.click();
  await shell.go('#/projects/beta');
  assert.equal(shell.find('parent')?.getAttribute('href'), '#/projects');
  assert.equal(shell.win.scrollY, 0);

  shell.win.scrollY = 80;
  await shell.go('#/projects');
  assert.equal(shell.win.scrollY, 300);
  assert.equal(shell.document.activeElement, shell.find('project:beta'));
  assert.equal(shell.find('project:beta')?.getAttribute('aria-current'), 'true');
  assert.equal(shell.find('project:alpha')?.getAttribute('aria-current'), null);

  await shell.go('#/history');
  assert.equal(shell.win.scrollY, 0);
  await shell.go('#/projects');
  assert.equal(shell.win.scrollY, 300);
  assert.equal(shell.document.activeElement, shell.find('project:beta'));

  const next = previewStatus('blocked');
  source.current = next;
  await shell.refresh();
  assert.equal(shell.win.scrollY, 300);
  assert.equal(shell.document.activeElement, shell.find('project:beta'));
  assert.equal(shell.find('project:beta')?.getAttribute('aria-current'), 'true');

  // Failure: losing the connection keeps the last update, labelled, with position intact.
  source.current = null;
  await shell.refresh();
  assert.equal(shell.win.scrollY, 300);
  assert.equal(shell.document.activeElement, shell.find('project:beta'));
  await shell.go('#/history');
  assert.ok(shell.text(shell.main).includes('Not responding'));
});

test('browser: freshness labels stream loss, failed fallback, healthy idle, sleep, late polls and restarts with a controlled clock', async () => {
  const stale = 30000; // ten 3-second polls
  const clock = { t: 1_800_000_000_000 };
  const make = (host: string, time: number) => ({ ...previewStatus('active'), host, time, serverId: 'one' });
  const source = { current: null as Record<string, unknown> | null };
  const shell = bootShell('#/today', source, { clock, stream: true });
  const stream = FakeStream.all[0];
  const stamp = (time: number) => new Date(time).toISOString().slice(11, 19);
  const first = make('first-host', clock.t);
  stream.emit('hello', { serverId: 'one' });
  stream.emit('snapshot', first);
  assert.equal(shell.fetches.count, 0);
  let page = shell.text(shell.main);
  assert.ok(page.includes('Live') && page.includes('Sources: 2 of 2') && page.includes(stamp(first.time)));

  // Healthy idle: beats keep the stream live though nothing changed, until the sources themselves go quiet.
  clock.t += stale - 3000;
  stream.emit('beat', { serverId: 'one', sent: clock.t, time: clock.t });
  assert.ok(shell.text(shell.main).includes('Live'));
  clock.t += 2 * stale;
  stream.emit('beat', { serverId: 'one', sent: clock.t, time: first.time });
  page = shell.text(shell.main);
  assert.ok(page.includes('Stale') && page.includes('sources have not been re-read'));
  stream.emit('beat', { serverId: 'one', sent: clock.t, time: clock.t });
  assert.ok(shell.text(shell.main).includes('Live'));
  const confirmed = clock.t;

  // Stream loss with a failed fallback keeps the dated data and exactly one poller.
  const before = shell.intervals.length;
  clock.t += stale + 1000;
  await shell.refresh();
  await shell.refresh();
  assert.equal(shell.intervals.length, before + 1);
  page = shell.text(shell.main);
  assert.ok(page.includes('Disconnected') && page.includes('Not responding') && page.includes(stamp(confirmed)));
  assert.ok(page.includes('first-host'));

  // Fallback recovers; a late older reply neither replaces data nor moves the confirmed time.
  const fresh = make('fresh-host', clock.t);
  source.current = fresh;
  await shell.refresh();
  assert.ok(shell.text(shell.main).includes('Polling') && shell.text(shell.main).includes(stamp(fresh.time)));
  source.current = make('late-host', confirmed);
  await shell.refresh();
  page = shell.text(shell.main);
  assert.ok(page.includes('fresh-host') && !page.includes('late-host') && page.includes(stamp(fresh.time)));
  stream.emit('snapshot', make('late-host', confirmed));
  assert.ok(!shell.text(shell.main).includes('late-host'));

  // Background sleep: resuming checks age at once and restores fresh data.
  clock.t += 3_600_000;
  source.current = make('woke-host', clock.t);
  const fetched = shell.fetches.count;
  await shell.resume();
  assert.equal(shell.fetches.count, fetched + 1);
  page = shell.text(shell.main);
  assert.ok(page.includes('woke-host') && page.includes(stamp(clock.t)) && !page.includes('Stale'));

  // A restarted server with a new ID replaces the session instead of mixing with it.
  stream.emit('hello', { serverId: 'two' });
  assert.equal(shell.location.reloads, 1);
  stream.emit('snapshot', { ...make('restart-host', clock.t - 3_000_000), serverId: 'two' });
  page = shell.text(shell.main);
  assert.ok(page.includes('restart-host') && !page.includes('woke-host'));
});

test('browser: phone shell keeps unknown routes, missing records and hostile text inert', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const status = previewStatus('active');
  (status.runs as { name: string }[])[0].name = hostile + 'x'.repeat(500);
  const shell = bootShell('#/projects/%E0%A4%A', { current: status });
  await shell.settle();
  assert.ok(!shell.text(shell.main).includes('Project not found'));
  assert.equal(shell.find('project:alpha')?.getAttribute('href'), '#/projects/alpha');
  await shell.go('#/projects/missing');
  assert.ok(shell.text(shell.main).includes('not in the latest update'));
  assert.equal(shell.find('parent')?.getAttribute('href'), '#/projects');
  await shell.go('#/history/nope');
  assert.ok(shell.text(shell.main).includes('Landing not found'));
  await shell.go('#/projects');
  assert.ok(shell.text(shell.main).includes(hostile));
  assert.ok(!shell.all().some(node => node.tag === 'img'));
  assert.ok(!shell.text(shell.main).includes('x'.repeat(200)));
  await shell.go('#/unknown');
  assert.equal(shell.find('tab:today')?.getAttribute('aria-current'), 'page');
});

test('unit: hills expose purpose and acceptance and are complete only when declared', async () => {
  const item = plain({ goals: [{ id: 'a', title: 'A' }] });
  try {
    steer(item, { 'hills.md': '## One\n\nPurpose: Do one.\nDone when: One works.\n\n## Two\n\nStatus: Completed\n\n## Three\n\nPurpose: Third.\n' },
      { 'a.md': goalFile('a', 'Three') });
    const run = await collectMission(item.target, 'p', new Map([['a', Date.now()]]));
    assert.deepEqual(run.hills.map(hill => [hill.id, hill.purpose, hill.acceptance, hill.completed]),
      [['one', 'Do one.', 'One works.', false], ['two', null, null, true], ['three', 'Third.', null, false]]);
    assert.equal(run.goals[0].state, 'landed');
  } finally {
    clean(item);
  }
});

test('browser: project route reaches hills and goals, labels hills honestly and survives a removed selection', async () => {
  const mission = (id: string, hills: unknown[], goals: unknown[]) => ({
    targetId: id, observedAt: 1, ambition: { state: 'present', text: `Ambition of ${id}`, truncated: false }, hills, goals, sources: [], unknowns: [],
  });
  const hill = (id: string, extra: Record<string, unknown> = {}) => ({ key: `x:${id}`, id, ordinal: 1, title: `Hill ${id}`, section: '', purpose: `Purpose ${id}`, acceptance: null, completed: false, ...extra });
  const goal = (id: string, state: string, hillId: string | null) => ({
    key: `x:${id}`, targetId: 'x', id, title: `Goal ${id}`, expectedOutcome: `Outcome ${id}`, state, origin: 'markdown', observedAt: 1, occurredAt: null,
    hill: hillId ? { state: 'linked', key: `x:${hillId}`, id: hillId, label: `Hill ${hillId}` } : { state: 'none', key: null, id: null, label: null },
  });
  const status = previewStatus('active') as { runs: Record<string, unknown>[] };
  // Two projects share goal and hill ids; alpha has a landed hill without acceptance, an explicit completion and unassigned work.
  status.runs[0].mission = mission('alpha', [hill('h1'), hill('h2', { completed: true, acceptance: 'Shown' })], [goal('g1', 'landed', 'h1'), goal('g2', 'ready', 'h2'), goal('g3', 'ready', null)]);
  status.runs[1].mission = mission('beta', [], [goal('g1', 'ready', null)]);
  (status.runs[0].engine as { active: unknown }).active = { goalId: 'g1', phase: 'checking' };
  // The eligible queue lists g3 before g2, opposite to the mission document order.
  const queued = (id: string, state: string) => ({ id, title: id, state, failures: 0, commit: null, reason: `Queue reason ${id}`, revised: false, dismissed: false, retryRequested: false });
  status.runs[0].goals = [queued('g1', 'running'), queued('g3', 'ready'), queued('g2', 'ready')];
  status.runs[0].evidence = { rows: [{ id: 'row-1', goalId: 'g1', attemptId: 'att-1', contract: null, commit: null, ts: Date.UTC(2026, 0, 2), attempted: true, verification: 'verified', landing: 'landed', current: true, records: [{ id: 'rec-1', kind: 'check', ts: Date.UTC(2026, 0, 2), result: 'passed', category: null, commit: null }], gaps: [] }], counts: {}, truncated: false, unknowns: [] };
  const source = { current: status as Record<string, unknown> | null };
  const shell = bootShell('#/projects', source);
  await shell.settle();
  assert.match(shell.text(shell.main), /2 projects configured/);

  await shell.go('#/projects/alpha');
  let page = shell.text(shell.main);
  assert.match(page, /Ambition of alpha/);
  assert.match(page, /Current hill: Hill h1, from active work on g1/);
  assert.match(page, /Next hill: unknown or tied/);
  assert.match(page, /Unassigned work \(1\)/);
  assert.ok(shell.find('goal:g3'));
  const order = shell.all().map(node => node.getAttribute('data-key')).filter(key => key === 'goal:g3' || key === 'goal:g2');
  assert.deepEqual(order.slice(0, 2), ['goal:g3', 'goal:g2']);
  assert.match(page, /Queue reason g3/);

  await shell.go('#/projects/alpha/hills/h1');
  page = shell.text(shell.main);
  assert.match(page, /does not complete the hill and no acceptance is stated/);
  assert.doesNotMatch(page, /Marked complete/);
  await shell.go('#/projects/alpha/hills/h2');
  assert.match(shell.text(shell.main), /Marked complete in hills\.md/);

  await shell.go('#/projects/beta');
  assert.match(shell.text(shell.main), /No hills are defined/);
  await shell.go('#/projects/beta/goals/g1');
  assert.match(shell.text(shell.main), /No evidence is recorded/);
  await shell.go('#/projects/alpha/goals/g1');
  assert.ok(shell.text(shell.main).includes('2026-01-02'));
  await shell.go('#/projects/alpha/evidence/row-1');
  assert.ok(shell.text(shell.main).includes('rec-1'));
  assert.equal(shell.find('parent')?.getAttribute('href'), '#/projects/alpha/goals/g1');

  // Snapshot drops the selected hill and then the whole project: Back targets still resolve.
  await shell.go('#/projects/alpha/hills/h2');
  (status.runs[0].mission as { hills: unknown[] }).hills = [hill('h1')];
  await shell.refresh();
  assert.match(shell.text(shell.main), /not in the latest update/);
  assert.equal(shell.find('parent')?.getAttribute('href'), '#/projects/alpha');
  status.runs.splice(0, 1);
  await shell.refresh();
  assert.equal(shell.find('parent')?.getAttribute('href'), '#/projects');
});

type Reply = { code: number; headers: Record<string, string>; body: string };

// Drives the real request handler with synthetic objects: no socket, Git or live state.
function handle(dashboard: Dashboard, method: string, url: string, host = '127.0.0.1:6299', headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise(resolve => {
    const request = Object.assign(Readable.from([]), { url, method, headers: { host, ...headers } });
    const reply: Reply = { code: 0, headers: {}, body: '' };
    const response = {
      headersSent: false,
      writeHead(code: number, head: Record<string, string>) { reply.code = code; reply.headers = head; this.headersSent = true; return this; },
      write(chunk: string) { reply.body += chunk; return true; },
      end(chunk?: string) { reply.body += chunk ?? ''; resolve(reply); },
    };
    dashboard.server.emit('request', request, response);
  });
}

const prefixedPage = '<html><head><meta name="viewport" content="width=device-width"></head><body><script type="module" src="/maxxing/app.js"></script></body></html>';
const memoryDashboard = (controls: { pause: boolean; task: boolean }) => createDashboard({
  repo: '/nonexistent/checkout', targets: [{ store: '/nonexistent/t.git', state: '/nonexistent/state', manifest: '/nonexistent/queue.json' }],
  base: '/maxxing', page: prefixedPage, script: 'void 0', controls, host: '127.0.0.1',
});

test('unit: prefixed read-only server serves page, script and detail under the base, with no token and POST refused', async () => {
  const dashboard = memoryDashboard({ pause: false, task: false });
  try {
    for (const path of ['/maxxing', '/maxxing/']) {
      const page = await handle(dashboard, 'GET', path);
      assert.equal(page.code, 200);
      assert.doesNotMatch(page.body, /maxxing-token|maxxing-controls|<button|<input|<form/);
    }
    assert.equal((await handle(dashboard, 'GET', '/maxxing/app.js')).body, 'void 0');
    assert.equal((await handle(dashboard, 'GET', '/maxxing/api/detail?target=missing&goal=x')).code, 400);
    // Deep links stay in the hash, so a reload of a nested view still reaches the page.
    assert.equal((await handle(dashboard, 'GET', '/maxxing/?x=1#/projects/beta')).code, 200);
    // A path outside the mount is not served.
    assert.equal((await handle(dashboard, 'GET', '/other/app.js')).code, 404);
    for (const action of ['pause', 'resume', 'drain', 'retry', 'dismiss', 'approve', 'reject']) {
      const refused = await handle(dashboard, 'POST', `/maxxing/api/actions/${action}`, '127.0.0.1:6299', { 'content-type': 'application/json', 'x-maxxing-token': 'guess' });
      assert.equal(refused.code, 403, action);
      assert.match(refused.body, /Read only/);
    }
    assert.equal((await handle(dashboard, 'PUT', '/maxxing/status.json')).code, 405);
  } finally {
    dashboard.close();
  }
});

test('unit: opt-in operator page keeps its token for a local viewer only and still checks every write', async () => {
  const dashboard = memoryDashboard({ pause: true, task: false });
  try {
    const local = await handle(dashboard, 'GET', '/maxxing/');
    assert.match(local.body, /name="maxxing-token" content="[a-f0-9]{48}"/);
    assert.match(local.body, /name="maxxing-controls" content="pause"/);
    const proxied = await handle(dashboard, 'GET', '/maxxing/', 'machine.example.invalid');
    assert.doesNotMatch(proxied.body, /maxxing-token/);
    const post = (host: string, token?: string) => handle(dashboard, 'POST', '/maxxing/api/actions/pause', host, { 'content-type': 'application/json', ...(token ? { 'x-maxxing-token': token } : {}) });
    assert.equal((await post('127.0.0.1:6299')).code, 403);
    assert.equal((await post('127.0.0.1:6299', 'wrong')).code, 403);
    const token = /name="maxxing-token" content="([a-f0-9]{48})"/.exec(local.body)![1];
    assert.equal((await post('machine.example.invalid', token)).code, 403);
    // A task action that is not enabled is refused even with a valid token.
    const task = await handle(dashboard, 'POST', '/maxxing/api/actions/retry', '127.0.0.1:6299', { 'content-type': 'application/json', 'x-maxxing-token': token });
    assert.equal(task.code, 403);
  } finally {
    dashboard.close();
  }
});

test('browser: under a path prefix, requests stay in the mount, nested Back keeps position and a dropped connection recovers without controls or writes', async () => {
  const source = { current: previewStatus('active') as Record<string, unknown> | null };
  const shell = bootShell('#/projects', source, { script: 'https://phone.example.invalid/maxxing/app.js', stream: true });
  await shell.settle();
  assert.equal(FakeStream.all[0].url, 'https://phone.example.invalid/maxxing/events');
  FakeStream.all[0].emit('hello', { serverId: 'one' });
  FakeStream.all[0].emit('snapshot', previewStatus('active'));
  await shell.settle();
  const row = shell.find('project:beta')!;
  shell.win.scrollY = 240;
  shell.document.activeElement = row;
  row.click();
  await shell.go('#/projects/beta');
  assert.equal(shell.find('parent')?.getAttribute('href'), '#/projects');
  await shell.go('#/projects');
  assert.equal(shell.win.scrollY, 240);
  assert.equal(shell.find('project:beta')?.getAttribute('aria-current'), 'true');

  // Reconnect: the stream drops, polling falls back under the same prefix, and the nested view survives.
  source.current = null;
  FakeStream.all[0].emit('error');
  await shell.settle();
  assert.equal(shell.win.scrollY, 240);
  source.current = previewStatus('blocked');
  await shell.refresh();
  await shell.go('#/projects/beta');
  assert.ok(shell.text(shell.main).length > 0);

  assert.ok(shell.fetches.requests.length > 0);
  for (const request of shell.fetches.requests) {
    assert.match(request.url, /^https:\/\/phone\.example\.invalid\/maxxing\/(status\.json|api\/detail)/);
    assert.equal(request.method, 'GET');
  }
  const actionLabel = /^(pause|resume|drain|retry|dismiss|approve|reject)$/i;
  assert.equal(shell.all().filter(node => ['form', 'textarea'].includes(node.tag) || (node.tag === 'button' && actionLabel.test(node.textContent))).length, 0);
});

test('browser: page declares Add to Home Screen metadata and keeps assets and API calls relative to the script', () => {
  const html = readFileSync(join(here, 'index.html'), 'utf8');
  assert.match(html, /name="viewport" content="[^"]*viewport-fit=cover/);
  assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /name="mobile-web-app-capable" content="yes"/);
  assert.match(html, /name="apple-mobile-web-app-title"/);
  assert.match(html, /name="theme-color"/);
  assert.doesNotMatch(html, /rel="manifest"|serviceWorker|maxxing-token/);
  const app = readFileSync(join(here, 'app.ts'), 'utf8');
  assert.doesNotMatch(app, /(fetch|EventSource)\(\s*['"`]\//);
  assert.doesNotMatch(app, /serviceWorker|localStorage|caches\./);
});

test('browser: DOM assertions for the phone shell are separate from the measured layout model', () => {
  const html = readFileSync(join(here, 'index.html'), 'utf8');
  const rule = (selector: string) => new RegExp(`${selector.replace(/[.[\]"=]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(html)?.[1] ?? '';

  // CSS declarations (not measurement): the stylesheet promises these properties.
  assert.match(rule('main.phone .tap'), /min-height: 44px/);
  assert.match(rule('main.phone .tap'), /min-width: 44px/);
  assert.match(rule('main.phone .tap'), /overflow-wrap: anywhere/);
  assert.match(rule('main.phone nav a'), /min-height: 48px/);
  assert.match(html, /safe-area-inset-bottom/);
  assert.match(html, /safe-area-inset-left/);
  assert.match(html, /a:focus-visible/);
  assert.match(rule('main.phone h1'), /color: var\(--orange\)/);
  assert.match(rule('main.phone h1:focus, main.phone h1:focus-visible'), /outline: none/);
  assert.doesNotMatch(html, /main\.phone h1:focus-visible\s*,[^{]*\{[^}]*outline: 3px/);
  assert.match(rule('main.phone a:focus-visible'), /outline: 3px solid var\(--orange\)/);

  // Computed layout model from those declarations; a real browser or device must still confirm it.
  for (const viewport of [320, 390, 430]) {
    for (const textScale of [1, 2]) {
      const content = viewport - 16 * 2;
      assert.ok(viewport / 3 >= 44, `${viewport} tab width`);
      assert.ok(content >= 16 * textScale * 8, `${viewport}px at ${textScale * 100}% leaves room to wrap text`);
    }
  }
});

const decl = (goalId: string, title: string, name: string | null, aliases: string[] = []) => ({ goalId, title, name, aliases });

test('unit: capabilities separate delivery from current proof across rollback, reintroduction and stale verification', () => {
  const second = rawLanding(full2, 25);
  const reversed = rawLanding(full1, 6, { commit: 'c'.repeat(40), time: 8 });

  const again = buildEvidence([...verifiedRun('a1', 1, { commit: full1 }), ...verifiedRun('a2', 20, { commit: full2 })], false, [second, reversed], new Map([['g', second]]));
  const [reintroduced] = buildCapabilities('p', [decl('g', 'Goal g', 'Search', ['Find'])], again);
  assert.deepEqual([reintroduced.state, reintroduced.everDelivered, reintroduced.named], ['verified', true, true]);
  assert.deepEqual(reintroduced.support.map(item => item.role).sort(), ['current-proof', 'rolled-back']);
  assert.ok(reintroduced.support.every(item => again.rows.some(row => row.id === item.rowId)));
  assert.equal(reintroduced.support.find(item => item.role === 'rolled-back')?.reversal, 'c'.repeat(12));

  const gone = buildEvidence(verifiedRun('a1', 1, { commit: full1 }), false, [reversed], new Map());
  const [rolledBack] = buildCapabilities('p', [decl('g', 'Goal g', 'Search')], gone);
  assert.deepEqual([rolledBack.state, rolledBack.everDelivered], ['rolled-back', true]);

  const firstKept = rawLanding(full1, 6);
  const staleEvents = [...verifiedRun('a1', 1, { commit: full1 }), evt(20, 'attempt.started', 'a2'), evt(21, 'check.finished', 'a2', { outcome: 'passed' }), evt(24, 'goal.landed', 'a2', { commit: full2 })];
  const stale = buildEvidence(staleEvents, false, [second, firstKept], new Map([['g', second]]));
  const [retained] = buildCapabilities('p', [decl('g', 'Goal g', 'Search')], stale);
  assert.equal(retained.state, 'retained-unproven');
  assert.deepEqual(retained.support.map(item => item.role).sort(), ['current-landing', 'stale-proof']);
});

test('unit: capabilities never infer presence from an unrelated tip, missing data or similar titles, and keep projects apart', () => {
  const other = { ...rawLanding(full2, 25), goal: 'h' };
  const events = verifiedRun('a1', 20, { commit: full2 }).map(event => ({ ...event, goalId: 'h' }));
  const evidence = buildEvidence(events, false, [other], new Map([['h', other]]));
  const caps = buildCapabilities('p', [decl('g', 'Same title', 'Search'), decl('h', 'Same title', null), decl('i', 'Same title', null)], evidence);
  const byGoal = new Map(caps.map(cap => [cap.goals[0].id, cap]));
  assert.deepEqual([byGoal.get('g')?.state, byGoal.get('g')?.everDelivered, byGoal.get('g')?.support.length], ['unknown', false, 0]);
  assert.deepEqual([byGoal.get('h')?.state, byGoal.get('h')?.named], ['verified', false]);
  assert.equal(byGoal.get('i')?.state, 'unknown');
  assert.equal(caps.length, 3);
  const [elsewhere] = buildCapabilities('q', [decl('h', 'Same title', null)], buildEvidence([], false, [], new Map()));
  assert.notEqual(elsewhere.key, byGoal.get('h')?.key);
  assert.equal(elsewhere.state, 'unknown');
});

test('browser: history searches capability names and aliases and links results to supporting rows', async () => {
  const cap = (key: string, name: string, extra: Record<string, unknown> = {}) => ({
    key, targetId: 'alpha', name, named: true, aliases: [], goals: [{ id: 'g1', title: 'Same title' }], everDelivered: true, state: 'verified',
    reason: 'Because.', support: [{ rowId: 'r1', goalId: 'g1', role: 'current-proof', commit: 'abc', ts: 0, reversal: null }], gaps: [], ...extra,
  });
  const status = previewStatus('active');
  const runs = status.runs as Record<string, unknown>[];
  runs[0].capabilities = [cap('alpha:name:search', 'Search', { aliases: ['Find'] })];
  runs[1].capabilities = [cap('beta:goal:g1', 'Same title', { named: false, state: 'unknown', everDelivered: false, support: [] })];
  runs[1].evidence = { rows: [], truncated: true, unknowns: [], counts: { attempted: 0, verified: 0, landed: 0, rolledBack: 0 } };
  const shell = bootShell('#/history', { current: status });
  await shell.settle();
  assert.ok(shell.text(shell.main).includes('Currently verified'));
  assert.ok(shell.text(shell.main).includes('no capability name declared'));
  const search = (value: string) => {
    const input = shell.find('search') as ShellNode & { value?: string };
    input.value = value;
    shell.document.activeElement = input;
    input.listeners.get('input')![0]();
  };
  search('find');
  assert.ok(shell.text(shell.main).includes('Search'));
  assert.ok(!shell.text(shell.main).includes('Same title'));
  assert.equal(shell.document.activeElement, shell.find('search'));
  search('zzz');
  assert.ok(shell.text(shell.main).includes('No capability name or alias matches'));
  assert.ok(shell.text(shell.main).includes('not proof'));
  await shell.go('#/history/capability/alpha%3Aname%3Asearch');
  assert.ok(shell.text(shell.main).includes('Current landing with matching verification'));
  assert.equal(shell.find('support:r1:current-proof')?.getAttribute('href'), '#/projects/alpha/evidence/r1');
  await shell.go('#/history/capability/missing');
  assert.ok(shell.text(shell.main).includes('Capability not found'));
  assert.ok(!shell.all().some(node => node.tag === 'img'));
});

const exp = (id: string, hypothesisId: string, extra: Record<string, unknown> = {}) => ({
  id, hypothesisId, goalId: 'example', status: 'completed', result: 'supported', evidence: ['rec-1'], hypothesis: `H ${hypothesisId}`,
  baseline: 'Before', experiment: 'Try it', observations: ['seen'], decision: 'Keep', completedAt: '2026-03-08T12:00:00Z', ...extra,
});
const learningRun = (id: string, raw: unknown, state = 'present') => ({
  ...(previewStatus('active').runs as Record<string, unknown>[])[0], id, name: id,
  learning: buildLearning(id, raw, new Set(['example']), state as 'present'),
});

async function learningShell(hash: string, time: string, runs: Record<string, unknown>[]) {
  const shell = bootShell(hash, { current: { ...previewStatus('active'), time: Date.parse(time), runs } });
  await shell.settle();
  return shell;
}

async function withZone<T>(zone: string, body: () => Promise<T>): Promise<T> {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  try { return await body(); } finally {
    if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
  }
}

const summaryPill = (shell: ReturnType<typeof bootShell>) => shell.all().filter(node => node.className.startsWith('pill')).at(-1)!.textContent;

test('unit: learning groups repeat deliveries, classifies conflicts and keeps unfinished studies out of tested outcomes', () => {
  const learning = buildLearning('alpha', [
    exp('r1', 'h1', { ingestedAt: 1 }), exp('r1', 'h1', { ingestedAt: 2, result: 'refuted' }),
    exp('r2', 'h2'), exp('r3', 'h2', { result: 'refuted' }),
    exp('r4', 'h3', { status: 'running', completedAt: null, result: null }),
    exp('r5', 'h4', { status: 'proposed', completedAt: null, result: null, evidence: [] }),
    exp('r6', 'h5', { evidence: [] }),
    exp('r7', 'h6', { result: 'refuted' }),
    exp('bad id', 'h7'),
  ], new Set(['example']));
  const by = (id: string) => learning.items.find(item => item.hypothesisId === id)!;
  assert.equal(learning.skipped, 1);
  assert.equal(by('h1').runs.length, 1);
  assert.equal(by('h1').result, 'refuted');
  assert.equal(by('h2').result, 'inconclusive');
  assert.ok(by('h2').conflict?.includes('disagree'));
  assert.equal(by('h3').stage, 'unfinished');
  assert.equal(by('h4').stage, 'proposed');
  assert.equal(by('h5').stage, 'unconfirmed');
  assert.equal(by('h5').result, null);
  assert.equal(by('h6').stage, 'tested');
  assert.equal(by('h6').result, 'refuted');
  assert.equal(buildLearning('alpha', undefined, new Set(), 'absent').state, 'absent');
  assert.equal(buildLearning('alpha', {}).state, 'malformed');
});

test('browser: Today counts distinct target and hypothesis pairs completed in the local day, including DST and midnight edges', async () => {
  await withZone('America/New_York', async () => {
    // 2026-03-08 is a 23-hour day in New York: 05:00Z to 04:00Z the next day.
    const runs = [learningRun('alpha', [
      exp('a1', 'h1', { completedAt: '2026-03-08T04:59:59Z' }),
      exp('a2', 'h2', { completedAt: '2026-03-08T05:00:00Z' }),
      exp('a3', 'h3', { completedAt: '2026-03-09T03:59:59Z' }),
      exp('a4', 'h4', { completedAt: '2026-03-09T04:00:00Z' }),
      exp('a3', 'h3', { completedAt: '2026-03-09T03:59:59Z', ingestedAt: '2026-03-12T00:00:00Z' }),
      exp('a5', 'h3', { completedAt: '2026-03-08T20:00:00Z', result: 'refuted' }),
      exp('a6', 'h5', { completedAt: '2026-03-08T20:00:00Z', evidence: [] }),
      exp('a7', 'h6', { status: 'running', completedAt: null, result: null }),
    ]), learningRun('beta', [exp('b1', 'h2', { completedAt: '2026-03-08T21:00:00Z', result: 'refuted' })])];
    const shell = await learningShell('#/today', '2026-03-08T16:00:00Z', runs);
    const page = shell.text(shell.main);
    assert.equal(summaryPill(shell), '3');
    assert.ok(page.includes('2026-03-08'));
    assert.ok(page.includes('America/New_York'));
    assert.ok(page.includes('UTC-04:00'));
    assert.ok(page.includes('1 supported, 1 refuted, 1 inconclusive'));
    assert.ok(page.includes('runs disagree'));
    assert.ok(!page.includes('Coverage is incomplete'));
  });
});

test('browser: Today shows a lower bound or unknown for missing coverage, never a false zero', async () => {
  await withZone('UTC', async () => {
    const done = exp('a1', 'h1', { completedAt: '2026-01-10T01:00:00Z' });
    const lower = await learningShell('#/today', '2026-01-10T12:00:00Z', [learningRun('alpha', [done]), learningRun('beta', undefined, 'absent')]);
    assert.equal(summaryPill(lower), 'At least 1');
    assert.ok(lower.text(lower.main).includes('lower bound'));
    const none = await learningShell('#/today', '2026-01-10T12:00:00Z', [learningRun('beta', undefined, 'absent')]);
    assert.equal(summaryPill(none), 'Unknown');
    assert.ok(none.text(none.main).includes('not zero'));
    const empty = await learningShell('#/today', '2026-01-10T12:00:00Z', [learningRun('gamma', [], 'empty')]);
    assert.equal(summaryPill(empty), '0');
    const missing = await learningShell('#/today', '2026-01-10T12:00:00Z', [{ ...learningRun('delta', []), learning: undefined }]);
    assert.equal(summaryPill(missing), 'Unknown');
    const bare = await learningShell('#/today', '2026-01-10T12:00:00Z', []);
    assert.equal(summaryPill(bare), 'Unknown');
  });
});

test('browser: History Learning shows each field, links known project and goal, and separates proposed from tested', async () => {
  await withZone('UTC', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const runs = [learningRun('alpha', [
      exp('a1', 'h1', { hypothesis: hostile, completedAt: '2026-01-10T01:00:00Z' }),
      exp('a2', 'h2', { status: 'running', completedAt: null, result: null, evidence: [] }),
      exp('a3', 'h3', { status: 'proposed', completedAt: null, result: null, evidence: [], goalId: 'unknown-goal' }),
    ])];
    const shell = await learningShell('#/history', '2026-01-10T12:00:00Z', runs);
    assert.equal(shell.find('learning')?.getAttribute('href'), '#/history/learning');
    await shell.go('#/history/learning');
    const page = shell.text(shell.main);
    for (const word of ['Hypothesis', 'Baseline', 'Experiment', 'Observations', 'Result', 'Supporting records', 'Decision', 'rec-1', 'Tested outcome', 'Unfinished experiment', 'Proposed study, not run', 'Goal: not known', hostile]) {
      assert.ok(page.includes(word), word);
    }
    assert.equal(shell.find('learning-project:alpha:h1')?.getAttribute('href'), '#/projects/alpha');
    assert.equal(shell.find('learning-goal:alpha:h1')?.getAttribute('href'), '#/projects/alpha/goals/example');
    assert.equal(shell.find('learning-goal:alpha:h3'), undefined);
    assert.equal(shell.find('parent')?.getAttribute('href'), '#/history');
    assert.ok(!shell.all().some(node => node.tag === 'img'));
  });
});

const withAmbition = (run: Record<string, unknown>, ambition: unknown) => { run.mission = { targetId: String(run.id), observedAt: 1, ambition, hills: [], goals: [], sources: [], unknowns: [] }; };

test('browser: Today leads with the live ambition as plain text before activity and Needs you', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const status = previewStatus('blocked') as { runs: Record<string, unknown>[] };
  status.runs = status.runs.slice(0, 1);
  withAmbition(status.runs[0], { state: 'present', text: `# Ambition\n\nExpand what people can build ${hostile}.\nSecond line of the opening.\n\nA later paragraph.\n`, truncated: true });
  const shell = bootShell('#/today', { current: status });
  await shell.settle();
  const page = shell.text(shell.main).replace(/\s+/g, ' ');
  const lead = shell.all().find(node => node.className === 'ambition-text')!;
  assert.equal(lead.textContent, `Expand what people can build ${hostile}. Second line of the opening.`);
  assert.ok(!page.includes('# Ambition'));
  assert.ok(page.indexOf('Expand what people') < page.indexOf('Needs you') && page.indexOf('Expand what people') < page.indexOf('Waiting for your judgment'));
  const children = shell.main.children;
  assert.equal(children[0].tag, 'header');
  assert.equal(children[1].className, 'banner fresh');
  assert.equal(children[2].className, 'ambition-block');
  const more = shell.all().find(node => node.tag === 'details')!;
  assert.ok(shell.text(more).includes('A later paragraph.'));
  assert.ok(page.includes('truncated'));
  assert.equal(shell.find('ambition:alpha')?.getAttribute('href'), '#/projects/alpha');
  assert.ok(!shell.all().some(node => node.tag === 'img' || node.tag === 'form' || node.tag === 'button'));
});

test('browser: the ambition block is styled centered rather than left-anchored', () => {
  const html = readFileSync(join(here, 'index.html'), 'utf8');
  const rule = html.split('\n').find(line => line.includes('main.phone .ambition-block {'))!;
  assert.match(rule, /text-align:\s*center/);
  assert.doesNotMatch(rule, /border-left/);
});

test('browser: Today shows a changed ambition after refresh', async () => {
  const status = previewStatus('active') as { runs: Record<string, unknown>[] };
  status.runs = status.runs.slice(0, 1);
  withAmbition(status.runs[0], { state: 'present', text: 'First direction.', truncated: false });
  const source = { current: status as Record<string, unknown> | null };
  const shell = bootShell('#/today', source);
  await shell.settle();
  assert.ok(shell.text(shell.main).includes('First direction.'));
  withAmbition(status.runs[0], { state: 'present', text: 'Second direction.', truncated: false });
  await shell.refresh();
  const page = shell.text(shell.main);
  assert.ok(page.includes('Second direction.') && !page.includes('First direction.'));
});

test('browser: Today names each project and admits missing ambition', async () => {
  const status = previewStatus('active') as { runs: Record<string, unknown>[] };
  withAmbition(status.runs[0], { state: 'present', text: 'Alpha direction.', truncated: false });
  delete status.runs[1].mission;
  const shell = bootShell('#/today', { current: status });
  await shell.settle();
  const blocks = shell.all().filter(node => node.className === 'ambition-block');
  assert.equal(blocks.length, 2);
  const [first, second] = blocks.map(node => shell.text(node).replace(/\s+/g, ' '));
  assert.ok(first.includes('alpha') && first.includes('Alpha direction.'));
  assert.ok(second.includes('beta') && second.includes('Ambition unknown') && !second.includes('Alpha direction.'));
  assert.ok(first.includes('Identity unknown'));

  const none = bootShell('#/today', { current: previewStatus('empty') });
  await none.settle();
  assert.ok(none.text(none.main).includes('no ambition to show'));
});
test('portfolio: changes in private registry take effect on refresh, never from directory names', async () => {
  const { collectPortfolio } = await import('./portfolio.ts');
  const f = fixture();
  try {
    const file = join(f.root, 'projects.json');
    const example = { slug:'example-one', name:'Example One' };
    const added = { slug:'example-two', name:'Second app' };
    const save = (items:unknown) => writeFileSync(file, JSON.stringify(items), {mode:0o600});
    const lanes = async () => (await collectPortfolio(f.root)).lanes.map(l => [l.project,l.name]);
    mkdirSync(join(f.root, 'unregistered'));
    save([example]);
    assert.deepEqual(await lanes(), [['example-one','Example One']]);
    save([added, example]);
    assert.deepEqual(await lanes(), [['example-two','Second app'], ['example-one','Example One']]);
    save([added]);
    assert.deepEqual(await lanes(), [['example-two','Second app']]);
    save([]);
    assert.deepEqual(await lanes(), []);
  } finally { clean(f); }
});

test('portfolio: rejects missing, malformed, redirected or nonprivate registries', async () => {
  const { collectPortfolio } = await import('./portfolio.ts');
  const f = fixture();
  try {
    const file = join(f.root, 'projects.json');
    const example = {slug:'demo',name:'Demo'};
    const reject = () => assert.rejects(collectPortfolio(f.root), /Portfolio unavailable/);
    await reject();
    for (const value of [null, {}, [null], [example,example], [{...example,extra:true}],
      Array.from({length:33},(_,i)=>({...example,slug:'demo-'+i})),
      ...['../other','a--b','prototype','feedback','constructor','z'.repeat(65)].map(slug=>[{...example,slug}]),
      ...['<script>','bad ','x'.repeat(65)].map(name=>[{...example,name}])]) {
      writeFileSync(file,JSON.stringify(value),{mode:0o600});
      await reject();
    }
    writeFileSync(file, '[{"slug":"first","slug":"second","name":"Demo"}]');
    await reject();
    writeFileSync(file, ' '.repeat(32768)+'[]');
    await reject();
    writeFileSync(file,JSON.stringify([example]));
    chmodSync(f.root,0o755);
    await reject();
    chmodSync(f.root,0o700);
    chmodSync(file,0o644);
    await reject();
    chmodSync(file,0o600);
    const other = join(f.root,'other');
    linkSync(file,other);
    await reject();
    rmSync(file);
    symlinkSync(other,file);
    await reject();
  } finally { clean(f); }
});

test('portfolio: separate live work, queue, holds and completed visit signals without sharing private text', async () => {
  const { collectPortfolio } = await import('./portfolio.ts');
  const f = fixture();
  const dir = join(f.root, 'maxxing');
  try {
    writeFileSync(join(f.root,'projects.json'), JSON.stringify([
      {slug:'maxxing',name:'MAXXING'}, {slug:'beach-walk',name:'Beach Walk'}, {slug:'japan',name:'Japan'},
    ]), {mode:0o600});
    mkdirSync(join(dir, 'steering/.maxxing/goals'), { recursive: true });
    mkdirSync(join(dir, 'state'));
    f.git('clone','--bare','--quiet','--template=',f.repo,join(dir,'target.git'));
    const privateText = 'private text in diary and process data';
    writeFileSync(join(f.root,'viewer-threads.json'),JSON.stringify({
      maxxing:{environmentId:'example',threadId:'thread:project:test%3A1',title:'Supervisor',extra:privateText},
      japan:{environmentId:'example',threadId:'../other',title:privateText},
      'beach-walk':{href:'javascript:alert(1)',title:privateText},
    }));
    writeFileSync(join(dir,'WORKER-HOLD'), privateText);
    const slot = { project:'maxxing', owner:process.pid, pid:process.pid, kind:'local', at:Date.now()/1000, text:privateText };
    writeFileSync(join(f.root,'slot-1.json'), JSON.stringify(slot));
    mkdirSync(join(f.root,'dispatch'));
    writeFileSync(join(f.root,'dispatch/status.json'), JSON.stringify({pid:process.pid,at:new Date().toISOString(),selected:['japan']}));
    mkdirSync(join(f.root,'waiting'));
    const ticket = 'd'.repeat(32);
    writeFileSync(join(f.root,'waiting','01-'+ticket),'');
    writeFileSync(join(f.root,'admissions.jsonl'), JSON.stringify({event:'queued',project:'japan',kind:'local',ticket}));
    mkdirSync(join(f.root,'supervision'));
    const visit = (hour: string) => join(f.root,'supervision','20261219T'+hour+'0000Z-'+ticket+'.md');
    writeFileSync(visit('10'), ['# Started 2026-12-19T10:00:00Z','## Finished 2026-12-19T10:05:00Z · discovery v1',
      'GitHub maxxing held - | '+privateText,'## Discovery index','Pending maxxing test deferred test.md','End discovery index'].join('\n'));
    writeFileSync(visit('11'),'# Started 2026-12-19T11:00:00Z');
    const second = 'f'.repeat(32);
    writeFileSync(join(f.root,'waiting','02-'+second),'');
    writeFileSync(join(f.root,'admissions.jsonl'),'\n'+JSON.stringify({event:'queued',project:'japan',kind:'live',ticket:second}),{flag:'a'});
    writeFileSync(join(dir,'state/active-attempt.json'),JSON.stringify({pid:process.pid,goalId:'example',phase:'building',updatedAt:'2020-01-01T00:00:00Z'}));
    const data = await collectPortfolio(f.root);
    assert.equal(data.queueSize,2);
    assert.equal(data.maxLive,3);
    assert.deepEqual(data.lanes[0].thread,{title:'Supervisor',href:'https://app.t3.codes/threads/example/thread%3Aproject%3Atest%253A1'});
    assert.equal(data.lanes[1].thread,null);
    assert.equal(data.lanes[2].thread,null);
    assert.deepEqual(data.lanes[2].tickets,[{kind:'local',position:1},{kind:'live',position:2}]);
    assert.ok(!data.lanes[0].error && data.lanes[0].attempt?.live === false);
    assert.equal(data.online,true);
    assert.equal(data.lanes[0].job,'local');
    assert.equal(data.lanes[0].error,false);
    assert.ok(!data.lanes[0].error && data.lanes[0].hold);
    assert.equal(data.lanes[2].selected,true);
    assert.equal(data.lanes[2].queued,1);
    assert.equal(data.lanes[2].job,null);
    assert.equal(data.visits.pending.maxxing,1);
    assert.equal(data.visits.github.maxxing,'held');
    assert.ok(data.visits.started! > data.visits.finished!);
    assert.ok(!JSON.stringify(data).includes(privateText));
    for (const [discovery, expected] of [['x', false], ['a'.repeat(64), true]] as const) {
      writeFileSync(join(f.root,'dispatch/maxxing.json'), JSON.stringify({discovery}));
      writeFileSync(join(f.root,'dispatch/status.json'),JSON.stringify({pid:process.pid,at:new Date().toISOString(),
        projects:{maxxing:'batch-one,batch-two'},enrolled:['maxxing']}));
      const lane = (await collectPortfolio(f.root)).lanes[0];
      assert.equal(lane.autonomous, expected);
      assert.equal(lane.worker, null);
      assert.ok(!lane.error);
    }
    for (const [capacity, reason, limit, label] of [[0,'cpu',0,'cpu'],[1,'thermal',1,'thermal'],
      [0,privateText,0,null],[8,'disk',null,null],[-1,'load',null,null]] as const) {
      writeFileSync(join(f.root,'dispatch/status.json'), JSON.stringify({pid:process.pid,at:new Date().toISOString(),
        maxLive:5, projects:{maxxing:'discover'}, enrolled:['maxxing'],selected:['demo'],admission:{capacity,reason}}));
      const result = await collectPortfolio(f.root);
      assert.equal(result.admissionLimit,limit);
      assert.equal(result.lanes[0].capacity,label);
      assert.ok(!JSON.stringify(result).includes(privateText));
    }
    const proposals = join(dir,'state/proposals.json');
    writeFileSync(proposals,JSON.stringify([{id:'sensitive-id',reason:'needs-human',whyNow:privateText,
      detail:'editable files total more than 65536 bytes at the landing tip'}]));
    const heldView = (await collectPortfolio(f.root)).lanes[0];
    assert.ok(!heldView.error);
    assert.deepEqual(heldView.proposalHolds,{total:1,sourceLimit:1});
    assert(!JSON.stringify(heldView).includes(privateText) && !JSON.stringify(heldView).includes('sensitive-id'));
    writeFileSync(proposals,'[]');
    const citation = 'Research hypothesis explore-'+'b'.repeat(20);
    for (const [category,summary,kind] of [['empty',citation,'research.recorded'],
      ['proposed',citation,'plan.proposed'],['empty',citation+' '+privateText,'plan.empty']]) {
      writeFileSync(join(dir,'state/events.jsonl'),JSON.stringify({ts:new Date().toISOString(),kind:'plan.finished',
        goalId:'planner',outcome:'finished',category,summary})+'\n');
      const view = (await collectPortfolio(f.root)).lanes[0];
      assert.ok(!view.error && view.events[0]?.kind===kind);
      assert.doesNotMatch(JSON.stringify(view),/native_improvements|explore-bbbb|private text/);
    }
    const supervisedGoals = join(dir,'supervised/steering/.maxxing/goals');
    mkdirSync(supervisedGoals, { recursive: true });
    writeFileSync(join(supervisedGoals,'live.md'),'---\ntitle: Live goal\npaths: [live.ts]\nchecks: ["true"]\n---\nLive.\n');
    for (const worker of ['empty-pass-limit','escalations-pending','startup-wait','socket-wait','inspect-startup','inspect-startup-limit','probe']) {
      writeFileSync(join(f.root,'dispatch/status.json'),JSON.stringify({pid:process.pid,at:new Date().toISOString(),
        projects:{maxxing:worker},supervised:['maxxing']}));
      const lane = (await collectPortfolio(f.root)).lanes[0];
      assert.ok(lane.autonomous, worker);
      assert.equal(lane.worker,worker);
      assert.ok(!lane.error && lane.total === 1 && lane.next === 'live');
    }
    const at = Date.now() + 60000;
    for (const reason of ['planner-cooldown', 'rest', privateText]) {
      writeFileSync(join(f.root,'dispatch/status.json'),JSON.stringify({pid:process.pid,at:new Date().toISOString(),
        projects:{maxxing:'planner-cooldown'},maxxingWake:{kind:'timer',scope:'maxxing',reason,release:privateText,at}}));
      const projection = await collectPortfolio(f.root);
      assert.equal(projection.lanes[0].wakeAt, reason === 'planner-cooldown' ? at : null);
      assert.ok(!JSON.stringify(projection).includes(privateText));
    }
    writeFileSync(join(f.root,'slot-1.json'),JSON.stringify({...slot,at:0}));
    assert.equal((await collectPortfolio(f.root)).lanes[0].job,null);
    writeFileSync(join(f.root,'slot-1.json'),JSON.stringify({...slot,pid:0}));
    assert.equal((await collectPortfolio(f.root)).lanes[0].job,null);
    writeFileSync(join(f.root,'slot-5.json'),JSON.stringify({...slot,kind:'live',at:Date.now()/1000}));
    for (const maxLive of [5,4,0,1e9,'5']) {
      writeFileSync(join(f.root,'dispatch/status.json'),JSON.stringify({maxLive}));
      const view = await collectPortfolio(f.root);
      assert.equal(view.maxLive,maxLive === 5 || maxLive === 4 ? maxLive : 3);
      assert.equal(view.lanes[0].job,maxLive === 5 ? 'live' : null);
    }
  } finally { clean(f); }
});

test('portfolio: a finite private landing needs verification until the enrollment catches up', async () => {
  const { collectPortfolio } = await import('./portfolio.ts');
  const f = fixture();
  const dir = join(f.root, 'demo');
  try {
    const before = f.git('-C',f.repo,'rev-parse','HEAD');
    const tip = f.land('guide');
    const goals = join(dir,'steering/.maxxing/goals');
    mkdirSync(goals,{recursive:true});
    mkdirSync(join(dir,'state'));
    mkdirSync(join(f.root,'dispatch'));
    writeFileSync(join(goals,'guide.md'),'---\nid: guide\ntitle: Guide\n---\nWrite guide.\n');
    writeFileSync(join(f.root,'projects.json'),JSON.stringify([{slug:'demo',name:'Demo'}]),{mode:0o600});
    writeFileSync(join(f.root,'dispatch/status.json'),JSON.stringify({pid:process.pid,at:new Date().toISOString(),enrolled:['demo']}));
    f.git('init','--bare','--quiet','--initial-branch=main','--template=',join(dir,'target.git'));
    f.git('--git-dir='+join(dir,'target.git'),'fetch','--quiet',f.repo,'main:main');
    for (const base of [before,tip]) {
      writeFileSync(join(f.root,'dispatch/demo.json'),JSON.stringify({base}));
      const lane = (await collectPortfolio(f.root)).lanes[0];
      assert.ok(!lane.error);
      assert.equal(lane.pendingVerification,base===before);
      assert.ok(!JSON.stringify(lane).includes(tip));
    }
    const at = new Date(Date.now()-20*60_000).toISOString();
    const ticket = 'e'.repeat(32);
    writeFileSync(join(f.root,'slot-1.json'), JSON.stringify({project:'demo',ticket,owner:process.pid,pid:process.pid,kind:'live',at:Date.now()/1000}));
    writeFileSync(join(f.root,'admissions.jsonl'),JSON.stringify({event:'start',project:'demo',kind:'live',ticket,at})+'\n');
    const beforeEngine = (await collectPortfolio(f.root)).lanes[0];
    assert.ok(!beforeEngine.error && beforeEngine.checkLauncher);
    for (const [observed,quietSeconds,busy] of [[true,0,true],[true,60,false],[false,0,false],[true,-1,false],[true,'0',false]] as const) {
      writeFileSync(join(f.root,'slot-1.json'),JSON.stringify({project:'demo',ticket,owner:process.pid,pid:process.pid,
        kind:'live',at:Date.now()/1000,progress:{observed,quietSeconds}}));
      const row=(await collectPortfolio(f.root)).lanes[0];
      assert.ok(!row.error);
      assert.equal(row.launcherBusy,busy);
      assert.equal(row.checkLauncher,!busy);
    }
    for (const ts of [at,new Date().toISOString()]) {
      writeFileSync(join(dir,'state/events.jsonl'),JSON.stringify({version:1,ts,kind:'engine.started',summary:'Started'})+'\n');
      const lane = (await collectPortfolio(f.root)).lanes[0];
      assert.ok(!lane.error);
      assert.equal(lane.checkLauncher,ts===at);
    }
  } finally { clean(f); }
});

test('portfolio: an unrelated launch leaves parked work in details and dependencies surface it', async () => {
  const { collectPortfolio } = await import('./portfolio.ts');
  const f = fixture();
  const dir = join(f.root,'demo');
  const goals = join(dir,'steering/.maxxing/goals');
  try {
    writeFileSync(join(f.root,'projects.json'),JSON.stringify([{slug:'demo',name:'Demo'}]),{mode:0o600});
    mkdirSync(goals,{recursive:true});
    mkdirSync(join(dir,'state/escalations'),{recursive:true});
    f.git('clone','--bare','--quiet','--template=',f.repo,join(dir,'target.git'));
    writeFileSync(join(dir,'state/escalations/guide.json'), JSON.stringify({goalId:'guide',attempts:[]}));
    writeFileSync(join(goals,'guide.md'),'---\nid: guide\ntitle: Guide\n---\nWrite guide.\n');
    const project = async () => {
      const lane = (await collectPortfolio(f.root)).lanes[0];
      assert.ok(!lane.error);
      return lane;
    };
    const escalation = join(dir,'state/escalations/guide.json');
    for (const [category,expected] of [['hung','No progress before the watchdog stopped the attempt'],
      ['review-rejected','Independent review rejected the change'],['check-failed','Required check failed'],
      ['patch-failed','Patch failed'],['interrupted','Attempt interrupted'],['oscillation','Repeated failure pattern'],['private-token',null],['constructor',null]]) {
      writeFileSync(escalation, JSON.stringify({goalId:'guide',category,reason:'private-reason',attempts:[]}));
      const lane = await project();
      assert.equal(lane.parkedCount,1);
      assert.deepEqual(lane.parkedReasons,expected ? {guide:expected} : {});
      assert.doesNotMatch(JSON.stringify(lane),/private-token|private-reason|constructor/);
    }
    assert.deepEqual((await project()).parked,['guide']);
    writeFileSync(join(dir,'state/active-attempt.json'),JSON.stringify({pid:process.pid,goalId:'other',phase:'building',updatedAt:new Date().toISOString()}));
    assert.deepEqual((await project()).parked,['guide']);
    rmSync(join(dir,'state/active-attempt.json'));
    assert.deepEqual((await project()).parked,['guide']);
    writeFileSync(join(goals,'next.md'),'---\nid: next\ntitle: Next\ndependsOn: [guide]\n---\nRead guide.\n');
    assert.deepEqual((await project()).attention,[{kind:'escalation',goal:'guide'}]);
    for (const id of ['one','two','three','four','five','six']) {
      writeFileSync(join(dir,'state/escalations',id+'.json'), JSON.stringify({goalId:id,category:'check-failed',attempts:[]}));
    }
    const many = await project();
    assert.equal(many.parkedCount,6);
    assert.equal(many.parked?.length,4);
    assert.deepEqual(Object.keys(many.parkedReasons ?? {}),many.parked);
    assert.deepEqual(many.attention,[{kind:'escalation',goal:'guide'}]);
    // Resolved files must not displace later open work, even beyond 50 filenames.
    for (const action of ['dismissed','retry-requests']) mkdirSync(join(dir,'state',action),{recursive:true});
    for (let i=0;i<53;i++) {
      const goalId='archived-'+i;
      writeFileSync(join(dir,'state/escalations',goalId+'.json'),JSON.stringify({goalId,category:'hung'}));
      const folder = i < 50 ? 'dismissed' : 'retry-requests';
      const decision = i < 50 ? {goalId,dismissedAt:'2026-01-01'} : {goalId,requestedAt:'2026-01-01',resetBudget:false};
      writeFileSync(join(dir,'state',folder,goalId+'.json'),JSON.stringify(decision));
    }
    const filtered = await project();
    assert.equal(filtered.decisionHistoryLimited,false);
    assert.equal(filtered.parkedCount,6);
    assert.deepEqual(filtered.attention,many.attention);
    assert.equal(filtered.ready,0);
    for (let i=0;i<24;i++) {
      const goalId='blocked-'+i;
      writeFileSync(join(dir,'state/escalations',goalId+'.json'),JSON.stringify({goalId,category:'hung'}));
    }
    const limited = await project();
    assert.equal(limited.decisionHistoryLimited,true);
    assert.equal(limited.ready,0);
    assert.deepEqual(limited.attention,many.attention);

  } finally { clean(f); }
});

test('portfolio: loopback only, no detail endpoint, steering or private data', async () => {
  const options = { repo:'/', portfolio:'/no-such-portfolio', targets:[], base:'/maxxing', page:prefixedPage,
    script:'', controls:{pause:false,task:false}, host:'127.0.0.1' };
  assert.throws(()=>createDashboard({...options,host:'0.0.0.0'}));
  assert.throws(()=>createDashboard({...options,controls:{pause:true,task:false}}));
  const dashboard = createDashboard({...options,viewerHost:'private.example.invalid'});
  try {
    assert.equal((await handle(dashboard,'GET','/maxxing/status.json','wrong.example.invalid')).code,403);
    assert.equal((await handle(dashboard,'GET','/maxxing/','private.example.invalid')).code,200);
    assert.equal((await handle(dashboard,'POST','/maxxing/api/actions/retry')).code,403);
    assert.equal((await handle(dashboard,'GET','/maxxing/api/detail')).code,404);
    assert.equal((await handle(dashboard,'GET','/maxxing/status.json')).code,500);
  } finally { dashboard.close(); }
});

test('browser: machine distinguishes selection, builds and stale data and has no steering route', () => {
  class Part extends ShellNode {
    prepend(node: ShellNode) { this.children.unshift(node); }
    querySelector(selector: string) {
      return this.children.find(n => n.tag === selector || '.' + n.className === selector) ?? null;
    }
    remove() {}
  }
  const node = (tag: string) => Object.assign(new Part(), {tag});
  const classes = new Set<string>();
  const elements = new Map(['connection','motion','message','hub','lanes','events','updated'].map(key=>[key,node(key)]));
  elements.get('connection')!.append(node('span'));
  const document = {
    body:{classList:{toggle:(name:string,on:boolean)=>on ? classes.add(name) : classes.delete(name), contains:(name:string)=>classes.has(name)}},
    getElementById:(key:string)=>elements.get(key) ?? elements.get('lanes')!.children.find(n=>n.id===key),
    querySelectorAll:()=>[], createElement:node, createElementNS:(_:string,tag:string)=>node(tag), addEventListener() {},
  };
  const now = {time: Date.now()};
  let tick = () => {};
  FakeStream.all = [];
  const source = stripTypeScriptTypes(readFileSync(join(here,'machine.ts'),'utf8'),{mode:'strip'})
    .replaceAll('import.meta.url',JSON.stringify('https://private.example.invalid/maxxing/app.js'));
  runInNewContext(source, { document, URL, EventSource:FakeStream, matchMedia:()=>({matches:false}),
    Date:class extends Date { static now() { return now.time; } },
    setInterval(fn:()=>void) { tick=fn; }, clearInterval() {} });
  const stream = FakeStream.all[0];
  assert.equal(stream.url,'https://private.example.invalid/maxxing/events');
  const lane = {project:'maxxing', name:'MAXXING', selected:true, events:[], attention:[], tools:[], tickets:[]};
  const data = {online:true, maxLive:5, visits:{started:now.time,finished:now.time,pending:{},github:{}},queueSize:0,lanes:[lane]};
  const text = (el:ShellNode):string => [el.textContent,...el.children.map(text)].join(' ');
  stream.emit('snapshot',{...data,time:now.time});
  const row = elements.get('lanes')!.children[0];
  assert.equal(row.className,'lane wait');
  assert.match(text(row),/Selected/);
  stream.emit('snapshot',{...data,admissionLimit:0,lanes:[{...lane,selected:false,worker:'plan',capacity:'cpu'}],time:++now.time});
  assert.match(text(row),/CPU load is high · automatic recheck/);
  assert.match(text(elements.get('hub')!),/0\/5 live · limit 0/);
  const stations = () => row.children[0].children[1].children.filter(n => n.className.startsWith('station'));
  const hot = () => stations().filter(n => n.className.includes('hot')).map(n => text(n).trim());
  assert.deepEqual(stations().map(n => text(n).trim()), ['Plan','Build','Check','Review','Health','Land']);
  assert.deepEqual(hot(), []);
  for (const [phase, label] of Object.entries({ planning:'Plan',preparing:'Build',building:'Build',checking:'Check',
    reviewing:'Review','awaiting-approval':'Review','health-checking':'Health',landing:'Land','rolling-back':'Land' })) {
    stream.emit('snapshot',{...data,lanes:[{...lane,attempt:{phase,live:true}}],time:++now.time});
    assert.deepEqual(hot(), [label]);
    assert.ok(!stations().some(n => n.className.includes('past')));
    if (phase==='health-checking') assert.match(text(row),/Candidate health/);
  }
  stream.emit('snapshot',{...data,lanes:[{...lane,attempt:{phase:'health-checking',live:true,baseline:true}}],time:++now.time});
  assert.match(text(row),/Baseline health/);
  stream.emit('snapshot',{...data,lanes:[{...lane,selected:false,worker:'rest'}],time:++now.time});
  assert.deepEqual(hot(), ['Plan']);
  assert.match(text(row),/Resting.*new goal, revision or direction.*No timed retry/);
  stream.emit('snapshot',{...data,lanes:[{...lane,selected:false,worker:'planner-cooldown',
    proposalHolds:{total:1,sourceLimit:1},events:[{kind:'plan.empty',ts:now.time}]}],time:++now.time});
  assert.match(text(row),/1 proposal held.*source size limit.*Other eligible goals can continue/);
  assert.match(text(row),/No goal proposed.*automatically/);
  assert.doesNotMatch(text(elements.get('message')!),/Needs you/);
  assert.match(text(elements.get('events')!),/No goal proposed/);
  stream.emit('snapshot',{...data,lanes:[{...lane,selected:false,worker:'planner-cooldown',
    events:[{kind:'research.recorded',ts:now.time}]}],time:++now.time});
  assert.deepEqual(hot(), ['Plan']);
  assert.match(text(row),/untested hypothesis.*No build requested/);
  assert.match(text(elements.get('events')!),/Research hypothesis saved/);
  stream.emit('snapshot',{...data,lanes:[{...lane,selected:false,worker:'inspect-evidence',ready:1}],time:++now.time});
  assert.match(text(row),/Evidence check stopped.*operator must verify the last run/);
  assert.match(text(elements.get('message')!),/No decisions waiting.*Operations.*1 ready · no automatic retry/);
  assert.deepEqual(hot(),[]);
  stream.emit('snapshot',{...data,lanes:[{...lane,selected:false,worker:'no-ready-goal',ready:0,parked:['demo']}],time:++now.time});
  assert.match(text(row),/1 parked · waiting for an authorized retry or new goal/);
  assert.doesNotMatch(text(elements.get('message')!),/Needs you|automatic retry/);
  assert.match(text(row),/Reason unavailable/);
  assert.match(text(row),/Parked · demo/);
  stream.emit('snapshot',{...data,time:++now.time,lanes:[{...lane,selected:false,worker:'no-ready-goal',ready:0,
    parkedCount:6,parked:['demo','two','three','four'],parkedReasons:{demo:'Required check failed'}}]});
  assert.match(text(row),/6 parked.*Required check failed.*2 more parked.*No automatic retry.*authorization/);
  assert.doesNotMatch(text(elements.get('message')!),/Needs you/);
  for (const [worker, detail] of [['registry-unavailable',/recheck membership/],['status-unavailable',/retry the status check/],['inspect-attempt',/Verify the last attempt/]] as const) {
    stream.emit('snapshot',{...data,lanes:[{...lane,selected:false,worker}],time:++now.time});
    assert.match(text(row),detail);
    assert.deepEqual(hot(),[]);
  }
  stream.emit('snapshot',{...data,lanes:[{...lane,selected:false,worker:'retry-wait',budgetUntil:now.time+60000}],time:++now.time});
  assert.match(text(row),/Build allowance exhausted.*Available/);
  assert.deepEqual(hot(), []);
  for (const worker of ['inspect-startup','inspect-startup-limit']) {
    stream.emit('snapshot',{...data,lanes:[{...lane,worker,selected:false,queued:1,tickets:[{kind:'local',position:1}]}],time:++now.time});
    assert.match(text(row),/Operator must verify the repair/);
    assert.match(text(elements.get('message')!),/Needs you.*Startup stopped.*operator must verify/);
    assert.deepEqual(hot(), []);
  }
  for (const job of [null,'local']) {
    stream.emit('snapshot',{...data,lanes:[{...lane,job,selected:false,worker:'socket-wait',wakeAt:now.time+60000}],time:++now.time});
    assert.match(text(row),job ? /Local work/ : /Workspace check pending.*Recheck/);
    assert.match(text(elements.get('message')!),/No decisions waiting.*The last Docker connection failed.*recheck automatically/);
    assert.deepEqual(hot(), []);
  }
  stream.emit('snapshot',{...data,lanes:[{...lane,job:'local',tickets:[{kind:'live',position:2}],queued:2}],time:++now.time});
  assert.match(text(elements.get('message')!),/No decisions waiting.*MAXXING has exclusive use.*queue order/);
  assert.deepEqual(hot(), []);
  stream.emit('snapshot',{...data,lanes:[{...lane,job:'local'}],time:++now.time});
  assert.doesNotMatch(text(elements.get('message')!),/exclusive use/);
  assert.deepEqual(hot(), []);
  stream.emit('snapshot',{...data,lanes:[{...lane,job:'live',ready:0,parked:['demo']}],time:++now.time});
  assert.match(text(row),/Launcher active.*No active attempt · 0 ready/);
  assert.deepEqual(hot(), []);
  stream.emit('snapshot',{...data,lanes:[{...lane,job:'live',checkLauncher:true}],time:++now.time});
  assert.match(text(row),/Check launcher/);
  stream.emit('snapshot',{...data,lanes:[{...lane,job:'live',launcherBusy:true}],time:++now.time});
  assert.match(text(row),/Launcher active.*Process activity detected/);
  assert.match(text(elements.get('message')!),/No decisions waiting.*monitoring activity/);
  assert.deepEqual(hot(), []);
  stream.emit('snapshot',{...data,lanes:[{...lane,selected:false,pendingVerification:true,landed:1,total:1}],time:++now.time});
  assert.match(text(row),/Verify landing/);
  assert.doesNotMatch(text(elements.get('message')!),/queue the next goal/);
  const active = {...lane,attempt:{phase:'reviewing',live:true,goal:'demo'}};
  stream.emit('snapshot',{...data,lanes:[active],time:++now.time});
  assert.equal(row.className,'lane run');
  assert.match(text(row),/Reviewing/);
  assert.ok(classes.has('motion'));
  const dial = elements.get('hub')!.children[1].children[0];
  assert.match(text(elements.get('hub')!),/1\/5 live/);
  const rotor = dial.children.find(child=>child.getAttribute('class')==='rotor')!;
  assert.equal(rotor.tag,'g');
  assert.equal(rotor.children[0].getAttribute('href'),'#build');
  assert.equal(rotor.children[0].getAttribute('x'),'17');
  now.time+=19000;
  stream.emit('beat',{time:now.time-19000});
  tick();
  assert.ok(classes.has('stale') && !classes.has('motion'));
  stream.emit('snapshot',{...data,time:now.time,lanes:[{...active,attempt:{...active.attempt,live:false}}]});
  assert.equal(row.className,'lane stop');
  assert.match(text(row),/Heartbeat unconfirmed/);
  assert.ok(!classes.has('stale'));
  const done = {...lane,selected:false,total:2,landed:2};
  const message = () => text(elements.get('message')!);
  stream.emit('snapshot',{...data,time:++now.time,lanes:[{...done,hold:true}]});
  assert.match(message(),/No decisions waiting.*worker on hold/);
  assert.doesNotMatch(message(),/new ideas/);
  const tickets = [{kind:'live',position:3},{kind:'local',position:4}];
  stream.emit('snapshot',{...data,time:++now.time,lanes:[{...done,hold:true,queued:3,tickets}]});
  assert.match(text(row),/Worker on hold.*Live #3 · Local #4/);
  stream.emit('snapshot',{...data,time:++now.time,lanes:[{...done,hold:true,attention:[{kind:'approval',goal:'demo'}]}]});
  assert.match(message(),/Needs you.*demo/);
  stream.emit('snapshot',{...data,time:++now.time,lanes:[done]});
  assert.match(message(),/Ready for new ideas.*MAXXING/);
  const thread = {title:'Supervisor',href:'https://app.t3.codes/threads/example/supervisor'};
  const blocked = {...lane,thread,attention:[{kind:'escalation',goal:'demo'}]};
  const held = {...done,project:'japan',name:'Japan',hold:true,thread:{title:'Project owner',href:'https://app.t3.codes/threads/example/owner'}};
  stream.emit('snapshot',{...data,time:++now.time,lanes:[blocked,held]});
  assert.match(message(),/MAXXING · demo is blocked.*Supervisor.*Japan.*worker on hold.*Project owner/);
  const link = elements.get('message')!.children[2].children[1];
  assert.equal(link.getAttribute('href'),thread.href);
  assert.equal(link.getAttribute('rel'),'noopener noreferrer');
  assert.equal(elements.get('message')!.children[3].children[1].getAttribute('href'),held.thread.href);
  assert.match(message(),/No decisions waiting.*Operations/);
  assert.doesNotMatch(message(),/Needs you/);
  stream.emit('snapshot',{...data,time:++now.time,lanes:[{...done,worker:'escalations-pending',autonomous:true}]});
  assert.match(message(),/Needs you.*MAXXING stopped planning.*parked goals/);
  stream.emit('snapshot',{...data,time:++now.time,lanes:[{...done,worker:'escalations-pending',autonomous:true,parked:['demo'],
    proposalHolds:{total:1,sourceLimit:1},decisionHistoryLimited:true}]});
  assert.match(message(),/Decision history is incomplete/);
  assert.match(text(row),/Resolve parked work before planning/);
  assert.match(text(row),/Ready and parked totals may be incomplete/);
  stream.emit('snapshot',{...data,time:++now.time,lanes:[{...done,worker:'no-ready-goal',ready:0,decisionHistoryLimited:true}]});
  assert.match(message(),/Partial decision history/);
  assert.doesNotMatch(message(),/No decisions waiting/);

  const issue = {...done,worker:'inspect-recovery',landed:1,handoff:true};
  const photos = {state:'unavailable',local:false,shared:true,at:now.time};
  stream.emit('snapshot',{...data,time:++now.time,photos,lanes:[issue]});
  assert.match(message(),/Operations.*Photo check incomplete/);
  assert.doesNotMatch(message(),/Needs you/);
  stream.emit('snapshot',{...data,time:++now.time,photos:{...photos,state:'permission'},lanes:[issue]});
  assert.match(message(),/Needs you.*Photos.*Operations.*recovery/);
  stream.emit('snapshot',{...data,time:++now.time,photos:{...photos,local:true,state:'checked'},lanes:[done]});
  assert.doesNotMatch(message(),/Needs you|Photos|recovery|Operations/);
  stream.emit('snapshot',{...data,time:++now.time,lanes:[{...done,worker:'bootstrap-pending'}]});
  assert.match(message(),/Operations.*handoff/);
  assert.doesNotMatch(message(),/Needs you|new ideas/);
  const added = {...done,project:'events',name:'New project',events:[{kind:'engine.started',ts:now.time}]};
  stream.emit('snapshot',{...data,time:++now.time,lanes:[added,done]});
  const board = elements.get('lanes')!;
  assert.equal(board.children.length,2);
  assert.equal(board.children[1],row);
  assert.match(text(board.children[0]),/New project/);
  assert.match(text(elements.get('events')!),/New project.*Engine started/);
  assert.doesNotMatch(text(board),/Japan/);
  stream.emit('snapshot',{...data,time:++now.time,lanes:[]});
  assert.equal(board.children.length,0);
  assert.doesNotMatch(text(elements.get('events')!),/New project/);
  assert.doesNotMatch(source,/api\/actions|innerHTML|localStorage/);
});

test('supervised delivery needs both destinations and the actual private tip', async () => {
  const { collectPortfolio } = await import('./portfolio.ts');
  const f = fixture();
  try {
    const dir = join(f.root,'maxxing');
    const goals = join(dir,'supervised/steering/.maxxing/goals');
    mkdirSync(goals,{recursive:true});
    for(const path of ['state','delivery']) mkdirSync(join(dir,path));
    mkdirSync(join(f.root,'dispatch'));
    writeFileSync(join(goals,'guide.md'),'---\nid: guide\ntitle: Guide\n---\nWrite guide.\n');
    writeFileSync(join(f.root,'projects.json'),JSON.stringify([{slug:'maxxing',name:'MAXXING'}]),{mode:0o600});
    writeFileSync(join(f.root,'dispatch/status.json'),JSON.stringify({
      pid:process.pid,at:new Date().toISOString(),enrolled:['maxxing'],supervised:['maxxing'],projects:{maxxing:'rest'},
    }));
    const main = f.git('-C',f.repo,'rev-parse','HEAD');
    const tip = f.land('guide');
    const bare = join(dir,'target.git');
    f.git('init','--bare','--quiet','--initial-branch=main','--template=',bare);
    f.git('--git-dir='+bare,'fetch','--quiet',f.repo,'main:main');
    const project = async () => {
      const lane = (await collectPortfolio(f.root)).lanes[0];
      assert.ok(!lane.error);
      assert(!JSON.stringify(lane).includes('secret-receipt'));
      return lane.delivery;
    };
    assert.equal(await project(),null);
    const pending = {goalId:'guide',candidate:tip,destination:'main',landedAt:1,stage:'awaiting-integration',
      retryAt:0,lastAction:'observe',reason:null,detail:'secret-receipt'};
    const published = {...pending,destination:'maxxing/landings',stage:'published',confirmed:tip,integrated:tip};
    const save = (rows:unknown[]) => writeFileSync(join(dir,'delivery/delivery.json'),
      JSON.stringify({version:1,observedAt:Date.now(),main,audit:tip,tip,rows}));
    save([published]);
    assert.equal(await project(),null);
    save([published,pending]);
    const view = await project();
    assert.equal(view?.pending,1);
    assert.equal(view?.items[0].destination,'main');
    assert.equal(view?.decisions,0);
    f.land('later');
    f.git('--git-dir='+bare,'fetch','--quiet',f.repo,'main:main');
    assert.equal(await project(),null);
  } finally {clean(f)}
});
