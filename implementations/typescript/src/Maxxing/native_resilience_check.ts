import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConnectivity, providerFailure } from './native_connectivity.ts';
import { openEngineEvents } from './native_events.ts';
import { canRepairCandidate, classifyFailure, EngineFailure, failureSignature, goalAttempts, isCounted,
  nextStrategy, openFailureHistory, oscillates, strategyInstruction, type AttemptRecord } from './native_failures.ts';
import { derivePreventionTasks, findImprovementProposals } from './native_improvements.ts';
import { runLoop } from './native_loop.ts';
import { planTargetProposals, targetProposal } from './native_planner.ts';
import { buildTriagePrompt, canRunTriage, parseTriageReply } from './native_triage.ts';
import { detectLandedReversal, validateAllowReversalGlobs, type LandedCommitSnapshot } from './native_reversal.ts';

import { applyReviewerBaseline, compareReviewerBaseline, corpusHash, evaluateReviewerCorpus, formatEvalReport,
  formatEvalReportJson, starterReviewerCorpus } from './native_eval_reviewer.ts';
import { reviewVerdict } from './native_review.ts';
import { buildOperatorStatus, formatOperatorStatus } from './native_status.ts';
import { appendEvent } from './native_operator_state.ts';
import { landedGoalIds, parseLandingLog } from './native_landings.ts';

function validateReversalGuard(): void {
  const live: LandedCommitSnapshot[] = [
    { commit: 'c1', goalId: 'g1', files: [
      { path: 'src/a.ts', beforeBlob: 'a0', afterBlob: 'a1' },
      { path: 'src/b.ts', beforeBlob: 'b0', afterBlob: 'b1' },
      { path: 'src/new.ts', beforeBlob: null, afterBlob: 'n1' },
    ] },
    { commit: 'c2', goalId: 'g2', files: [{ path: 'src/a.ts', beforeBlob: 'a1', afterBlob: 'a2' }] },
  ];
  assert.deepEqual(detectLandedReversal(live, new Map([['src/b.ts', 'b0']])),
    { path: 'src/b.ts', earlierCommit: 'c1', earlierGoalId: 'g1', restoredBlob: 'b0' });
  assert.equal(detectLandedReversal(live, new Map([['src/a.ts', 'a0']]))?.earlierCommit, 'c1');
  assert.equal(detectLandedReversal(live, new Map([['src/new.ts', null]]))?.restoredBlob, null);
  assert.equal(detectLandedReversal(live, new Map([['src/a.ts', 'a3'], ['src/b.ts', 'b2'], ['other.ts', 'a0']])), null);
  const both = new Map<string, string | null>([['src/a.ts', 'a0'], ['src/b.ts', 'b0']]);
  assert.equal(detectLandedReversal(live, both, { allowReversal: ['src/a.ts'] })?.path, 'src/b.ts');
  assert.equal(detectLandedReversal(live, both, { allowReversal: ['src/*.ts'] }), null);
  assert.equal(detectLandedReversal(live, both, { allowReversal: ['src/**'] }), null);
  for (const bad of ['*', '**', '**/*', '/*', '', '../a', 'a/../b', '/abs/a.ts']) {
    assert.throws(() => validateAllowReversalGlobs([bad]));
  }
  assert.deepEqual(validateAllowReversalGlobs(['src/**', 'docs/a.md']), ['src/**', 'docs/a.md']);
  assert.equal(detectLandedReversal(live, both, { approval: 'human' }), null);
}

function validateTriage(): void {
  const hash = 'c'.repeat(64);
  const base = { goalId: 'g1', contractHash: hash, category: 'check-failed', usedTriageHashes: new Set<string>() };
  assert.equal(canRunTriage(base).allowed, true);
  assert.equal(canRunTriage({ ...base, category: 'review-rejected' }).allowed, true);
  for (const category of ['oscillation', 'landed-reversal', 'operator-rejected', 'provider-outage', 'patch-failed', 'hung', 'timeout']) {
    assert.equal(canRunTriage({ ...base, category }).allowed, false);
  }
  assert.equal(canRunTriage({ ...base, goalId: 'repair-g1' }).allowed, false);
  assert.equal(canRunTriage({ ...base, usedTriageHashes: new Set([hash]) }).allowed, false);
  assert.equal(canRunTriage({ ...base, usedTriageHashes: new Set(['d'.repeat(64)]) }).allowed, true);
  const prompt = buildTriagePrompt({ goalId: 'g1', title: 'T', body: 'B', category: 'check-failed',
    diagnostic: 'D'.repeat(10_000), diffExcerpt: 'F'.repeat(10_000), checkLogExcerpt: 'L'.repeat(10_000) + 'failure detail' });
  assert.match(prompt, /failure detail$/);
  assert.throws(() => buildTriagePrompt({ goalId: 'g1', title: 'T', body: 'B'.repeat(72_000),
    category: 'check-failed', diagnostic: 'D' }), /prompt budget/);
  assert.ok(prompt.length < 13_000);
  assert.doesNotMatch(prompt, /D{4001}|F{4001}|L{4001}/);
  const astral = '\u{1F600}';
  const split = 'a'.repeat(3988) + astral + 'b'.repeat(20);
  const splitTail = 'b'.repeat(20) + astral + 'a'.repeat(3988);
  const roundTrips = (text: string) => Buffer.from(text, 'utf8').toString('utf8') === text;
  for (const field of ['diagnostic', 'diffExcerpt'] as const) {
    const out = buildTriagePrompt({ goalId: 'g1', title: 'T', body: 'B', category: 'check-failed', diagnostic: 'D', [field]: split });
    assert.ok(roundTrips(out));
    assert.ok(out.includes('a'.repeat(3988) + '[truncated]'));
    assert.ok(!out.includes(astral));
  }
  const tailOut = buildTriagePrompt({ goalId: 'g1', title: 'T', body: 'B', category: 'check-failed', diagnostic: 'D', checkLogExcerpt: splitTail });
  assert.ok(roundTrips(tailOut));
  assert.ok(tailOut.endsWith('[truncated]' + 'a'.repeat(3988)));
  assert.ok(!tailOut.includes(astral));
  const intact = 'a'.repeat(3000) + astral + 'b'.repeat(500);
  const intactOut = buildTriagePrompt({ goalId: 'g1', title: 'T', body: 'B', category: 'check-failed', diagnostic: intact, checkLogExcerpt: intact });
  assert.ok(roundTrips(intactOut));
  assert.equal(intactOut.split(intact).length - 1, 2);
  assert.match(prompt, /read-only/);
  assert.match(prompt, /no tools/);
  assert.match(prompt, /strict bare JSON/);
  assert.deepEqual(parseTriageReply('{"action":"retry","guidance":"fix it"}'), { action: 'retry', guidance: 'fix it' });
  assert.deepEqual(parseTriageReply('{"action":"escalate","diagnosis":"d"}'), { action: 'escalate', diagnosis: 'd' });
  assert.deepEqual(parseTriageReply('{"action":"escalate","diagnosis":"d","suggestedClarification":"c"}'),
    { action: 'escalate', diagnosis: 'd', suggestedClarification: 'c' });
  for (const bad of ['', 'nope', '```json\n{"action":"retry","guidance":"x"}\n```', '[]',
    '{"action":"retry","guidance":"x","extra":1}', '{"action":"retry"}', '{"action":"retry","guidance":""}',
    `{"action":"retry","guidance":"${'x'.repeat(1001)}"}`, '{"action":"stop","guidance":"x"}',
    '{"action":"escalate","diagnosis":""}', '{"action":"escalate","diagnosis":"d","suggestedClarification":""}',
    '{"action":"escalate","diagnosis":"d","guidance":"x"}']) {
    assert.throws(() => parseTriageReply(bad), /triage reply/);
  }
}

function validateReviewerEval(): void {
  assert.ok(starterReviewerCorpus.length >= 6);
  assert.equal(corpusHash(starterReviewerCorpus), corpusHash(starterReviewerCorpus.map(item => ({ raw: item.raw, label: item.label, id: item.id }))));
  assert.match(corpusHash(starterReviewerCorpus), /^[0-9a-f]{64}$/);
  const report = evaluateReviewerCorpus(starterReviewerCorpus);
  assert.equal(report.ok, true);
  assert.equal(report.mismatches, 0);
  assert.equal(report.matched, report.total);
  const flawed = evaluateReviewerCorpus(starterReviewerCorpus, item =>
    item.id === 'reject-fenced' ? 'approve' : item.id === 'accept-clean' ? 'reject' : reviewVerdict(item.raw).approved ? 'approve' : 'reject');
  assert.equal(flawed.ok, false);
  assert.equal(flawed.falseAccepts, 1);
  assert.equal(flawed.falseRejects, 1);
  assert.equal(flawed.mismatches, 2);
  assert.deepEqual(compareReviewerBaseline(report, report), { corpusMatched: true, deltaMatched: 0, regressed: false });
  assert.equal(applyReviewerBaseline(report, report).ok, true);
  const regressed = applyReviewerBaseline(flawed, report);
  assert.deepEqual(regressed.baselineComparison, { corpusMatched: true, deltaMatched: -2, regressed: true });
  assert.equal(regressed.ok, false);
  const changed = applyReviewerBaseline(report, { corpusHash: 'f'.repeat(64), matched: report.matched });
  assert.equal(changed.baselineComparison?.corpusMatched, false);
  assert.equal(changed.ok, false);
  assert.deepEqual(JSON.parse(formatEvalReportJson(report)), report);
  assert.match(formatEvalReport(flawed), /MISMATCH reject-fenced/);
}

async function validateLandedOnlyDependency(): Promise<void> {
  const tip = 'b'.repeat(40);
  const state = new Map<string, unknown>();
  const landed = new Set(['seed', 'landed-only']);
  const dispatched: string[] = [];
  const goal = { id: 'after-landing', hill: 'fixture-hill', title: 'After', acceptance: 'Pass', nonGoals: [], dependsOn: ['landed-only'],
    whyNow: 'Needed', editableFiles: ['file'], contextFiles: [], checks: [] };
  let reply: unknown = { goals: [goal] };
  const io = {
    objective: 'Fixture', reviewer: { provider: 'copilot', model: 'fixture-reviewer', effort: 'low' } as const,
    manifestGoals: [], target: { scope: () => true, checks: [['true']], workspace: true, hillIds: ['fixture-hill'] },
    readTip: () => tip, readObjective: () => 'Fixture', readTree: () => ({ paths: ['file'], sizes: new Map([['file', 1]]) }),
    async infer(): Promise<string> { return assert.fail('Used patch inference'); },
    async planInWorkspace() {
      const out = JSON.stringify(reply);
      reply = { goals: [], reason: 'Nothing further' };
      return out;
    },
    now: () => Date.UTC(2026, 0, 1), readFailures: () => '{}',
    readState: (file: string) => state.get(file), writeState: (file: string, value: unknown) => { state.set(file, structuredClone(value)); },
  };
  await runLoop([{ id: 'seed', dependsOn: [] }], {
    readLanded: () => landed, runGoal(id) { dispatched.push(id); landed.add(id); }, reportFailure(_id, error) { throw error; },
  }, io as never);
  assert.deepEqual(dispatched, ['after-landing']);
  assert.deepEqual((state.get('admitted.json') as { id: string }[]).map(item => item.id), ['after-landing']);

  // Unknown dependencies and ID collisions with landed goals are still rejected.
  const scope = () => true;
  const known = new Set(['seed']);
  const paths = ['file'];
  assert.ok(targetProposal(goal, known, paths, scope, ['fixture-hill'], new Set(['landed-only'])));
  assert.equal(targetProposal(goal, known, paths, scope, ['fixture-hill']), undefined);
  assert.equal(targetProposal({ ...goal, dependsOn: ['missing'] }, known, paths, scope, ['fixture-hill'], new Set(['landed-only'])), undefined);
  assert.equal(targetProposal({ ...goal, id: 'landed-only', dependsOn: [] }, known, paths, scope, ['fixture-hill'], new Set(['landed-only'])), undefined);
  // Known-but-not-landed IDs are rejected; an earlier proposal in the same reply is accepted.
  assert.equal(targetProposal({ ...goal, dependsOn: ['seed'] }, known, paths, scope, ['fixture-hill'], new Set(['landed-only'])), undefined);
  assert.throws(() => planTargetProposals(JSON.stringify({ goals: [{ ...goal, dependsOn: ['seed'] }] }), known, paths, scope, ['fixture-hill'], new Set(['landed-only'])), /Invalid planner reply/);
  const first = { ...goal, id: 'first-goal', dependsOn: [] };
  const second = { ...goal, id: 'second-goal', dependsOn: ['first-goal'] };
  assert.deepEqual(planTargetProposals(JSON.stringify({ goals: [first, second] }), known, paths, scope, ['fixture-hill'], new Set(['landed-only'])).goals, [first, second]);
}

async function validateProposalProvenance(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'maxxing-provenance-'));
  try {
    const events = openEngineEvents(root);
    const tip = 'a'.repeat(40);
    const state = new Map<string, unknown>([['proposals.json', [{ id: 'legacy', title: 'Legacy', rawPrompt: 'SECRET-PROMPT', unrelated: 'UNRELATED-FIELD' }]]]);
    const ok = { id: 'prov-ok', hill: 'fixture-hill', title: 'Ok', acceptance: 'Pass', nonGoals: [], dependsOn: [],
      whyNow: 'Needed now token=hunter2 ' + 'w'.repeat(400), editableFiles: ['file'], contextFiles: [], checks: [] };
    const bad = { ...ok, id: 'prov-held', editableFiles: ['oversized'], whyNow: 'Waiting' };
    const landed = new Set<string>();
    let reply: unknown = { goals: [ok, bad] };
    const planner = (sink: typeof events) => ({
      objective: 'Fixture', reviewer: { provider: 'copilot', model: 'fixture-reviewer', effort: 'low' } as const,
      manifestGoals: [], target: { scope: () => true, checks: [['true']], workspace: false, hillIds: ['fixture-hill'] },
      readTip: () => tip, readObjective: () => 'Fixture',
      readTree: () => ({ paths: ['file', 'oversized'], sizes: new Map([['file', 1], ['oversized', 180_000]]) }),
      async infer() {
        const out = JSON.stringify(reply);
        reply = { goals: [], reason: 'Nothing further' };
        return out;
      },
      now: () => Date.UTC(2026, 0, 1), readFailures: () => '{"prereq":{"count":2,"reason":"blocked"}}',
      readState: (file: string) => state.get(file), writeState: (file: string, value: unknown) => { state.set(file, structuredClone(value)); },
      sink,
    });
    const run = (sink: typeof events, events2 = sink) => {
      const { sink: _, ...io } = planner(sink);
      return runLoop([{ id: 'prereq', dependsOn: [] }], {
        readLanded: () => landed, runGoal(id) { landed.add(id); }, reportFailure(_id, error) { throw error; },
      }, io as never, undefined, { events: events2, history: undefined as never });
    };
    await run(events);
    const rows = () => readFileSync(join(root, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(row => row.kind === 'proposal.held' || row.kind === 'proposal.admitted');
    const first = rows();
    const byId = (id: string) => first.filter(row => row.provenance.proposalId === id);
    assert.equal(byId('prov-ok').length, 1);
    assert.equal(byId('prov-ok')[0].kind, 'proposal.admitted');
    assert.equal(byId('prov-ok')[0].provenance.hill, 'fixture-hill');
    assert.match(byId('prov-ok')[0].provenance.plannerPass, /^pass-[a-f0-9]{16}$/);
    assert.ok(byId('prov-ok')[0].provenance.whyNow.length <= 160);
    assert.equal(byId('prov-ok')[0].contractHash, byId('prov-ok')[0].provenance.identity);
    assert.deepEqual((state.get('admitted.json') as { id: string }[]).map(goal => goal.id), ['prov-ok']);
    assert.equal(byId('prov-held')[0].kind, 'proposal.held');
    assert.equal(byId('prov-held')[0].provenance.whyNow, 'Waiting');
    // A saved legacy proposal is never attributed to the later pass and has no rationale.
    assert.equal(byId('legacy')[0].provenance.plannerPass, undefined);
    assert.equal(byId('legacy')[0].provenance.whyNow, undefined);
    assert.equal(Date.parse(byId('legacy')[0].provenance.decidedAt), Date.UTC(2026, 0, 1));
    const raw = readFileSync(join(root, 'events.jsonl'), 'utf8');
    assert.doesNotMatch(raw, /SECRET-PROMPT|UNRELATED-FIELD|hunter2/);

    reply = { goals: [], reason: 'Nothing further' };
    await run(events);
    state.set('proposals.json', [ok]);
    await run(events);
    assert.equal(rows().length, first.length);

    const failing = { ...events, emit() { throw new Error('journal unavailable'); } } as typeof events;
    state.clear();
    reply = { goals: [{ ...ok, id: 'prov-fail' }] };
    landed.clear();
    await assert.rejects(run(events, failing), /journal unavailable/);
    // The admission is durable even though its provenance could not be recorded.
    assert.ok((state.get('admitted.json') as { id: string }[]).some(goal => goal.id === 'prov-fail'));
    assert.equal(rows().some(row => row.provenance.proposalId === 'prov-fail'), false);
  } finally {
    rmSync(root, { recursive: true });
  }
}

function validateHeartbeatAttemptNumber(): void {
  const dir = mkdtempSync(join(tmpdir(), 'maxxing-heartbeat-'));
  const record = { version: 1, pid: process.pid, goalId: 'one', attemptId: 'attempt-1',
    startedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:01.000Z' };
  const status = (extra: Record<string, unknown>) => {
    writeFileSync(join(dir, 'active-attempt.json'), JSON.stringify({ ...record, ...extra }));
    return buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [], invalid: [] },
      landings: { landings: [], rolledBack: [], truncated: false }, isAlive: () => true });
  };
  try {
    const control = status({});
    assert.equal(control.active?.attemptNumber, 1);
    assert.equal(control.warnings.includes('active-attempt.json: invalid heartbeat'), false);
    assert.equal(status({ attemptNumber: 3 }).active?.attemptNumber, 3);
    for (const bad of [0, -1, 1.5, Number.NaN, '2', null]) {
      const result = status({ attemptNumber: bad });
      assert.equal(result.active, undefined);
      assert.ok(result.warnings.includes('active-attempt.json: invalid heartbeat'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function validateLandedHeldProposals(): void {
  const dir = mkdtempSync(join(tmpdir(), 'maxxing-held-'));
  try {
    writeFileSync(join(dir, 'proposals.json'), JSON.stringify([
      { id: 'held-landed', title: 'Landed', reason: 'needs-human' },
      { id: 'held-open', title: 'Open', reason: 'needs-human' },
    ]));
    const landing = { commit: 'c'.repeat(40), time: 1, subject: 'Land', goalId: 'held-landed', files: [] };
    const status = buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [], invalid: [] },
      landings: { landings: [landing], rolledBack: [], truncated: false }, isAlive: () => true });
    const text = JSON.stringify(status.needsYou);
    assert.equal(text.includes('held-landed'), false);
    assert.equal(text.includes('held-open'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function validateMixedHashLandings(): void {
  const current = 'a'.repeat(64);
  const stale = 'b'.repeat(64);
  const record = (digit: string, trailers: string): string => `\x1e${digit.repeat(40)}\x1f1\x1fLand\x1f${trailers}\x1f\n`;
  const landed = (output: string): string[] => [...landedGoalIds(parseLandingLog(output).landings,
    [{ id: 'mixed', contractHashes: [current] }])];
  const mixed = record('1', `Goal-Id: mixed\nContract-Hash: ${stale}\n`) + record('2', 'Goal-Id: mixed\n');
  assert.deepEqual(landed(mixed), ['mixed'], 'hashed and hashless landings for one goal are credited');
  assert.deepEqual(landed(record('1', `Goal-Id: mixed\nContract-Hash: ${stale}\n`)
    + record('2', `Goal-Id: mixed\nContract-Hash: ${'c'.repeat(64)}\n`)), [], 'only mismatched hashed landings stay uncredited');
  assert.deepEqual(landed(record('2', `Goal-Id: mixed\nContract-Hash: ${current}\n`)), ['mixed']);
  for (const trailers of ['Goal-Id: mixed\ngoal-id: mixed\n', 'Goal-Id: mixed\nGOAL-ID:\n', `Goal-Id: mixed\nContract-Hash: ${current}\ncontract-hash: ${current}\n`,
    'Goal-Id: mixed\nContract-Hash:\ncontract-hash: \n']) {
    assert.deepEqual(landed(record('3', trailers)), [], `duplicate trailers rejected: ${JSON.stringify(trailers)}`);
  }
}

function validateRollbackOrder(): void {
  const target = '1'.repeat(40);
  const record = (hash: string, trailers: string): string => `\x1e${hash}\x1f1\x1fLand\x1f${trailers}\x1f\n`;
  const landed = (output: string): string[] => [...landedGoalIds(parseLandingLog(output).landings, [{ id: 'rb', contractHashes: [] }])];
  const land = record(target, 'Goal-Id: rb\n');
  const rollback = record('2'.repeat(40), `Rollback-Of: ${target}\n`);
  assert.deepEqual(landed(rollback + land), [], 'newest-first rollback suppresses the landing');
  assert.deepEqual(landed(land + rollback), [], 'out-of-order rollback still suppresses the landing');
  assert.deepEqual(landed(land + record('2'.repeat(40), `rollback-of: ${target}\n`)), ['rb'], 'rollback trailer is case-exact');
  assert.deepEqual(landed(land), ['rb']);
}

function validateEscalatedSummaryRedaction(): void {
  const dir = mkdtempSync(join(tmpdir(), 'maxxing-escalated-'));
  const goal = { id: 'esc-goal', title: 'Escalated', priority: 1, dependsOn: [], contractHashes: ['a'.repeat(64)],
    approval: 'auto', source: 'fixture' } as const;
  try {
    mkdirSync(join(dir, 'escalations'));
    writeFileSync(join(dir, 'escalations', 'esc-goal.json'), '{}');
    writeFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ version: 1, ts: '2026-01-01T00:00:00.000Z', kind: 'goal.escalated',
      goalId: 'esc-goal', category: 'check-failed', summary: 'token=abc123SECRET\u001b[31m\nsk-live999 https://u:p@example.com/x' })}\n`);
    const status = buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [goal], invalid: [] },
      landings: { landings: [], rolledBack: [], truncated: false }, isAlive: () => true });
    const item = status.needsYou.find(entry => entry.kind === 'escalated');
    assert.ok(item);
    assert.equal(/abc123SECRET|sk-live999|u:p@|[\u0000-\u001f\u007f-\u009f]/.test(item.summary), false);
    assert.ok(item.summary.endsWith('(check-failed)'));
    assert.equal(item.retryResetsFailures, true);
    assert.ok(item.command.includes('esc-goal'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function validateNeedsYouLimitGuard(): void {
  const dir = mkdtempSync(join(tmpdir(), 'maxxing-limit-'));
  try {
    writeFileSync(join(dir, 'proposals.json'), JSON.stringify(Array.from({ length: 7 }, (_, index) =>
      ({ id: `held-${index}`, title: `Held ${index}`, reason: 'needs-human' }))));
    const status = (needsYouLimit: number) => buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [], invalid: [] },
      landings: { landings: [], rolledBack: [], truncated: false }, isAlive: () => true, needsYouLimit });
    const all = status(Infinity);
    assert.equal(all.needsYou.length, 7);
    assert.equal(all.needsYouOverflow, 0);
    for (const bad of [Number.NaN, -1, 1.5, -Infinity]) {
      const result = status(bad);
      assert.equal(result.needsYou.length, 5);
      assert.equal(result.needsYouOverflow, 2);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function validateProviderHealthUnusableCategory(): void {
  const dir = mkdtempSync(join(tmpdir(), 'maxxing-health-'));
  const now = new Date('2026-01-01T00:00:00.000Z');
  const status = (providers: Record<string, unknown>) => {
    writeFileSync(join(dir, 'provider-health.json'), JSON.stringify({ providers }));
    return buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [], invalid: [] },
      landings: { landings: [], rolledBack: [], truncated: false }, isAlive: () => true, now });
  };
  const healthy = { status: 'ok', consecutiveFailures: 0, backoffUntil: null, lastCategory: null, updatedAt: '' };
  const blocked = (lastCategory: unknown) => ({ status: 'down', consecutiveFailures: 3,
    backoffUntil: '2026-01-02T00:00:00.000Z', lastCategory, updatedAt: '' });
  const warning = 'Invalid provider-health.json';
  try {
    const control = status({ alpha: healthy });
    assert.equal(control.warnings.includes(warning), false);
    assert.equal(status({ alpha: healthy, beta: blocked('rate-limit') }).warnings.includes(warning), false);
    const mixed = status({ alpha: healthy, beta: blocked('mystery') });
    assert.ok(mixed.warnings.includes(warning));
    assert.equal(mixed.providers.length, 2);
    assert.equal(mixed.providers.find(provider => provider.name === 'beta')?.backingOff, true);
    assert.equal(mixed.providers.find(provider => provider.name === 'alpha')?.backingOff, false);
    assert.equal(mixed.warnings.some(text => text.includes('mystery') || text.includes('beta')), false);
    for (const bad of [0, {}]) {
      const nonString = status({ alpha: healthy, beta: blocked(bad) });
      assert.ok(nonString.warnings.includes(warning));
      assert.equal(nonString.providers.find(provider => provider.name === 'beta')?.backingOff, true);
      assert.equal(nonString.warnings.some(text => text.includes('beta')), false);
    }
    for (const bad of [0, {}, '']) {
      const badDeadline = status({ alpha: healthy, beta: { ...blocked('rate-limit'), backoffUntil: bad } });
      assert.ok(badDeadline.warnings.includes(warning));
      assert.equal(badDeadline.providers.length, 2);
      assert.ok(badDeadline.providers.some(provider => provider.name === 'beta' && provider.status === 'down'));
      assert.equal(badDeadline.warnings.some(text => text.includes('beta')), false);
    }
    const omitted = blocked(null) as Record<string, unknown>;
    delete omitted.lastCategory;
    assert.equal(status({ alpha: healthy, beta: omitted }).warnings.includes(warning), false);
    assert.equal(status({ alpha: healthy, beta: blocked(null) }).warnings.includes(warning), false);
    // JSON.stringify turns NaN/Infinity into null, so write raw text for the Infinity case.
    for (const bad of [null, 'three', {}, true]) {
      const badCount = status({ alpha: healthy, beta: { ...blocked('rate-limit'), consecutiveFailures: bad } });
      assert.ok(badCount.warnings.includes(warning));
      assert.equal(badCount.providers.length, 2);
      assert.equal(badCount.providers.find(provider => provider.name === 'alpha')?.backingOff, false);
      assert.equal(badCount.warnings.some(text => text.includes('beta') || text.includes('three')), false);
    }
    writeFileSync(join(dir, 'provider-health.json'),
      `{"providers":{"alpha":${JSON.stringify(healthy)},"beta":${JSON.stringify(blocked('rate-limit')).replace('"consecutiveFailures":3', '"consecutiveFailures":1e999')}}}`);
    const infinite = buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [], invalid: [] },
      landings: { landings: [], rolledBack: [], truncated: false }, isAlive: () => true, now });
    assert.ok(infinite.warnings.includes(warning));
    assert.equal(infinite.providers.length, 2);
    assert.equal(infinite.providers.every(provider => Number.isFinite(provider.consecutiveFailures)), true);
    const garbled = status({ alpha: healthy, beta: { ...blocked('rate-limit'), backoffUntil: 'not-a-time' } });
    assert.ok(garbled.warnings.includes(warning));
    assert.equal(garbled.providers.length, 2);
    assert.ok(garbled.providers.some(provider => provider.name === 'beta' && provider.status === 'down'));
    assert.equal(garbled.warnings.some(text => text.includes('not-a-time') || text.includes('beta')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function validateProviderFailureRetainedWhileBackedOff(): void {
  const dir = mkdtempSync(join(tmpdir(), 'maxxing-retain-'));
  const now = new Date('2026-01-01T00:00:00.000Z');
  const event = (kind: string, attemptId: string, category?: string) => JSON.stringify({ version: 1, ts: '2026-01-01T00:00:00.000Z',
    kind, goalId: 'g', attemptId, summary: '', ...(category ? { category } : {}) });
  const status = (backingOff: boolean) => {
    writeFileSync(join(dir, 'events.jsonl'), [event('attempt.started', 'a1'), event('attempt.failed', 'a1', 'rate-limit'),
      event('attempt.started', 'a2'), event('attempt.failed', 'a2', 'check-failed')].join('\n') + '\n');
    writeFileSync(join(dir, 'provider-health.json'), JSON.stringify({ providers: { alpha: backingOff
      ? { status: 'down', consecutiveFailures: 3, backoffUntil: '2026-01-02T00:00:00.000Z', lastCategory: 'rate-limit', updatedAt: '' }
      : { status: 'ok', consecutiveFailures: 0, backoffUntil: null, lastCategory: null, updatedAt: '' } } }));
    return buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [], invalid: [] },
      landings: { landings: [], rolledBack: [], truncated: false }, isAlive: () => true, now });
  };
  try {
    const admission = (...rows: string[]) => {
      writeFileSync(join(dir, 'events.jsonl'), rows.join('\n') + '\n');
      rmSync(join(dir, 'provider-health.json'), { force: true });
      const built = buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [], invalid: [] },
        landings: { landings: [], rolledBack: [], truncated: false }, isAlive: () => true, now });
      return { built, text: formatOperatorStatus(built) };
    };
    const blockedAdmission = admission(event('attempt.started', 'a1'), event('attempt.failed', 'a1', 'budget-exhausted'));
    assert.deepEqual(blockedAdmission.built.resourceAdmissionBlock, { goalId: 'g' });
    assert.equal(blockedAdmission.built.lastProviderFailure, undefined);
    assert.equal(blockedAdmission.built.readyFailures, undefined);
    assert.match(blockedAdmission.text, /Resource admission: g blocked by machine\/quota admission/);
    const reasoned = (summary: string) => admission(event('attempt.started', 'a1'),
      JSON.stringify({ version: 1, ts: '2026-01-01T00:00:00.000Z', kind: 'attempt.failed', goalId: 'g', attemptId: 'a1', category: 'budget-exhausted', summary }));
    for (const reason of ['machine', 'quota', 'forecast']) {
      const specific = reasoned(`Resource admission wait: ${reason}`);
      assert.deepEqual(specific.built.resourceAdmissionBlock, { goalId: 'g', reason });
      assert.match(specific.text, new RegExp(`Resource admission: g blocked by ${reason} admission`));
    }
    const malformed = reasoned('Resource admission wait: disk');
    assert.deepEqual(malformed.built.resourceAdmissionBlock, { goalId: 'g' });
    assert.match(malformed.text, /blocked by machine\/quota admission/);
    const recovered = admission(event('attempt.failed', 'a1', 'budget-exhausted'), event('attempt.succeeded', 'a2'));
    assert.equal(recovered.built.resourceAdmissionBlock, undefined);
    assert.doesNotMatch(recovered.text, /Resource admission/);
    const providerOnly = admission(event('attempt.failed', 'a1', 'rate-limit'));
    assert.equal(providerOnly.built.resourceAdmissionBlock, undefined);
    assert.equal(status(false).lastProviderFailure, undefined);
    assert.deepEqual(status(true).lastProviderFailure, { goalId: 'g', category: 'rate-limit', phase: 'unknown' });
    const downStatus = (backoffUntil: string | null) => {
      writeFileSync(join(dir, 'events.jsonl'), [event('attempt.started', 'a1'), event('attempt.failed', 'a1', 'rate-limit')].join('\n') + '\n');
      writeFileSync(join(dir, 'provider-health.json'), JSON.stringify({ providers: { alpha:
        { status: 'down', consecutiveFailures: 3, backoffUntil, lastCategory: 'rate-limit', updatedAt: '' } } }));
      const built = buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [], invalid: [] },
        landings: { landings: [], rolledBack: [], truncated: false }, isAlive: () => true, now });
      return { built, text: formatOperatorStatus(built) };
    };
    for (const expired of [null, '2025-12-31T00:00:00.000Z']) {
      const { built, text } = downStatus(expired);
      assert.equal(built.providers[0]?.backingOff, false);
      assert.match(text, /Provider: alpha down \(rate-limit\) - no active backoff, recovery possible now/);
      assert.doesNotMatch(text, /Engine: backoff/);
      assert.deepEqual(built.warnings, []);
    }
    const blocked = downStatus('2026-01-02T00:00:00.000Z');
    assert.equal(blocked.built.providers[0]?.backingOff, true);
    assert.match(blocked.text, /Provider: alpha down until 2026-01-02T00:00:00.000Z \(rate-limit\)/);
    assert.doesNotMatch(blocked.text, /recovery possible/);
    assert.match(blocked.text, /Engine: backoff/);
    assert.deepEqual(blocked.built.lastProviderFailure, { goalId: 'g', category: 'rate-limit', phase: 'unknown' });
    const phased = (phase: string) => JSON.stringify({ version: 1, ts: '2026-01-01T00:00:00.000Z', kind: 'attempt.phase',
      goalId: 'g', attemptId: 'a1', summary: `Attempt phase: ${phase}` });
    const interleaved = (withPhase: boolean, phase = 'reviewing') => {
      writeFileSync(join(dir, 'events.jsonl'), [event('attempt.started', 'a1'), ...(withPhase ? [phased(phase)] : []),
        event('attempt.started', 'a2'), event('attempt.failed', 'a2', 'check-failed'), event('attempt.succeeded', 'a3'),
        event('attempt.failed', 'a1', 'rate-limit'), event('attempt.failed', 'a4', 'check-failed')].join('\n') + '\n');
      return buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [], invalid: [] },
        landings: { landings: [], rolledBack: [], truncated: false }, isAlive: () => true, now }).lastProviderFailure;
    };
    assert.deepEqual(interleaved(true, 'reviewing'), { goalId: 'g', category: 'rate-limit', phase: 'reviewing' });
    assert.deepEqual(interleaved(true, 'building'), { goalId: 'g', category: 'rate-limit', phase: 'building' });
    assert.deepEqual(interleaved(false), { goalId: 'g', category: 'rate-limit', phase: 'unknown' });
    const unusable = (raw: string) => {
      writeFileSync(join(dir, 'events.jsonl'), [event('attempt.started', 'a1'), event('attempt.failed', 'a1', 'rate-limit')].join('\n') + '\n');
      writeFileSync(join(dir, 'provider-health.json'), raw);
      return buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [], invalid: [] },
        landings: { landings: [], rolledBack: [], truncated: false }, isAlive: () => true, now });
    };
    for (const raw of ['{not json', JSON.stringify({ providers: [] })]) {
      const built = unusable(raw);
      assert.ok(built.warnings.includes('Invalid provider-health.json'));
      assert.equal(built.lastProviderFailure, undefined);
      assert.equal(built.providerBlockingUnknown, true);
      assert.match(formatOperatorStatus(built), /Provider recovery: unknown/);
    }
    for (const raw of ['{not json', JSON.stringify({ providers: [] })]) {
      writeFileSync(join(dir, 'events.jsonl'), [event('attempt.started', 'a1'), event('attempt.failed', 'a1', 'check-failed')].join('\n') + '\n');
      writeFileSync(join(dir, 'provider-health.json'), raw);
      const noEvidence = buildOperatorStatus({ target: dir, stateDir: dir, goals: { goals: [], invalid: [] },
        landings: { landings: [], rolledBack: [], truncated: false }, isAlive: () => true, now });
      assert.ok(noEvidence.warnings.includes('Invalid provider-health.json'));
      assert.equal(noEvidence.providerBlockingUnknown, undefined);
      assert.equal(formatOperatorStatus(noEvidence).includes('Provider recovery: unknown'), false);
    }
    const mixed = unusable(JSON.stringify({ providers: {
      alpha: { status: 'down', consecutiveFailures: 3, backoffUntil: '2026-01-02T00:00:00.000Z', lastCategory: 'rate-limit', updatedAt: '' },
      beta: 'corrupt' } }));
    assert.ok(mixed.warnings.includes('Invalid provider-health.json'));
    assert.equal(mixed.providers.find(provider => provider.name === 'alpha')?.backingOff, true);
    assert.deepEqual(mixed.lastProviderFailure, { goalId: 'g', category: 'rate-limit', phase: 'unknown' });
    const mixedBadBackoff = unusable(JSON.stringify({ providers: {
      alpha: { status: 'down', consecutiveFailures: 3, backoffUntil: '2026-01-02T00:00:00.000Z', lastCategory: 'bogus', updatedAt: '' },
      beta: 'corrupt' } }));
    assert.ok(mixedBadBackoff.warnings.includes('Invalid provider-health.json'));
    assert.equal(mixedBadBackoff.lastProviderFailure, undefined);
    assert.equal(mixedBadBackoff.providerBlockingUnknown, undefined);
    assert.equal(mixedBadBackoff.providers.find(provider => provider.name === 'alpha')?.backingOff, true);
    assert.doesNotMatch(formatOperatorStatus(mixedBadBackoff), /Provider recovery: unknown/);
    assert.equal(formatOperatorStatus(mixed).includes('Provider recovery: unknown'), false);
    assert.equal(mixed.providerBlockingUnknown, undefined);
    const healthyBuilt = unusable(JSON.stringify({ providers: { alpha:
      { status: 'ok', consecutiveFailures: 0, backoffUntil: null, lastCategory: null, updatedAt: '' } } }));
    assert.deepEqual(healthyBuilt.warnings, []);
    assert.equal(formatOperatorStatus(healthyBuilt).includes('Provider recovery'), false);
    for (const backoffUntil of ['not-a-date', 7, '']) {
      const built = unusable(JSON.stringify({ providers: { alpha:
        { status: 'down', consecutiveFailures: 3, backoffUntil, lastCategory: 'rate-limit', updatedAt: '' } } }));
      assert.ok(built.warnings.includes('Invalid provider-health.json'));
      const text = formatOperatorStatus(built);
      assert.doesNotMatch(text, /recovery possible now/);
      if (built.providers.length) assert.match(text, /Provider: alpha down.*recovery state unknown/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function validateResilienceFixture(): Promise<void> {
  validateHeartbeatAttemptNumber();
  validateProviderFailureRetainedWhileBackedOff();
  validateProviderHealthUnusableCategory();
  validateNeedsYouLimitGuard();
  validateEscalatedSummaryRedaction();
  validateLandedHeldProposals();
  validateMixedHashLandings();
  validateRollbackOrder();
  await validateProposalProvenance();
  await validateLandedOnlyDependency();
  validateReversalGuard();
  validateTriage();
  validateReviewerEval();
  const root = mkdtempSync(join(tmpdir(), 'maxxing-resilience-'));
  const events = openEngineEvents(root);
  const history = openFailureHistory(root, events);
  const heartbeat = join(root, 'active-attempt.json');
  const read = (name: string) => JSON.parse(readFileSync(join(root, name), 'utf8'));
  const base = '3'.repeat(40);
  const contract = 'a'.repeat(64);
  const route = { provider: 'copilot', model: 'fixture-builder' } as const;
  try {
    const goal = goalAttempts({ events, history }, 'one', contract, base);
    assert.equal(goal.strategy(), 'direct');
    goal.begin('attempt-1', goal.strategy(), route);
    goal.current()?.phase('checking');
    const active = read('active-attempt.json');
    assert.deepEqual(Object.keys(active).sort(), ['version', 'pid', 'goalId', 'contractHash', 'attemptId', 'attemptNumber',
      'strategy', 'phase', 'provider', 'model', 'startedAt', 'updatedAt', 'baseCommit'].sort());
    assert.equal(active.phase, 'checking');
    assert.equal(active.pid, process.pid);
    assert.equal(active.attemptNumber, 1);
    assert.equal(active.baseCommit, base);
    assert.ok(Date.parse(active.updatedAt) >= Date.parse(active.startedAt));
    events.emit({ kind: 'check.finished', summary: 'Authorization: Bearer fixture-private-value\n' + 'x'.repeat(400) });
    const failureA = "Expected x at /private/tmp/maxxing-check-ABCDE1/path, revision abcdef1234, 2026-01-01T12:00:00Z";
    const failureB = "Expected x at /private/tmp/maxxing-check-ABCDE2/path, revision abcdef9999, 2026-01-02T12:20:00Z";
    assert.equal(failureSignature('check-failed', failureA), failureSignature('check-failed', failureB));
    goal.fail(new EngineFailure('check-failed', failureA), '1'.repeat(40));
    assert.equal(existsSync(heartbeat), false);

    const resumed = goalAttempts({ events, history }, 'one', contract, base);
    assert.equal(resumed.strategy(), 'diagnose');
    assert.match(strategyInstruction(resumed.strategy())!, /baseline behavior before modifying tests/);
    assert.equal(resumed.diagnostic(), failureA);
    resumed.begin('attempt-2', resumed.strategy(), route);
    assert.equal(read('active-attempt.json').attemptNumber, 2);
    resumed.fail(new EngineFailure('hung', 'no output'), '2'.repeat(40));
    assert.equal(resumed.strategy(), 'alternative');
    assert.match(strategyInstruction(resumed.strategy())!, /Do not run long-running commands or watch mode/);
    resumed.begin('attempt-3', resumed.strategy(), route);
    assert.throws(() => resumed.fail(new EngineFailure('check-failed', failureB), '1'.repeat(40)), /oscillates/);
    assert.equal(existsSync(heartbeat), false);
    const saved = history.read(contract).attempts;
    assert.equal(nextStrategy(saved), 'alternative');
    assert.ok(oscillates(saved.map(({ tree: _, ...row }) => row)));
    assert.ok(oscillates(saved.map(({ signature: _, ...row }) => row)));

    history.escalate('one', contract, 'oscillation');
    assert.equal(read('escalations/one.json').attempts.length, 3);
    assert.match(readFileSync(join(root, 'escalations/one.md'), 'utf8'), /\| attempt-2 \| diagnose \| failed \| hung \|/);
    const report = readFileSync(join(root, 'escalations/one.md'), 'utf8');
    assert.ok(saved[0].signature && report.includes(saved[0].signature));
    assert.ok(report.includes('evidence/attempt-2'));
    assert.ok(report.includes(`retry ${root} one`));
    assert.ok(report.includes(`dismiss ${root} one`));
    assert.equal(classifyFailure(new EngineFailure('landed-reversal', 'fixture')), 'landed-reversal');
    assert.equal(isCounted('landed-reversal'), true);
    assert.equal(canRepairCandidate('landed-reversal'), false);
    const second: AttemptRecord = { ...saved[0], attempt: 'other-goal' };
    history.record('two', 'b'.repeat(64), second);
    history.record('two', 'b'.repeat(64), second);
    const [file, ...duplicates] = readdirSync(join(root, 'improvements'));
    assert.match(file, /^improve-[a-f0-9]{20}\.json$/);
    assert.deepEqual(duplicates, []);
    assert.deepEqual(read(`improvements/${file}`).goals.sort(), ['one', 'two']);

    const duplicateState = mkdtempSync(join(tmpdir(), 'maxxing-duplicate-'));
    try {
      const signature = failureSignature('check-failed', 'shared failure');
      const failed = (attempt: string) => ({ attempt, strategy: 'direct', outcome: 'failed', category: 'check-failed',
        timestamp: '2026-01-01T00:00:00Z', signature });
      writeFileSync(join(duplicateState, 'attempt-history.json'), JSON.stringify({
        ['1'.repeat(64)]: { goalId: 'g1', history: { attempts: [failed('dup'), failed('u1')] } },
        ['2'.repeat(64)]: { goalId: 'g2', history: { attempts: [failed('dup'), failed('u2')] } },
      }));
      const { proposals } = findImprovementProposals(duplicateState);
      assert.equal(proposals.length, 1);
      assert.deepEqual(proposals[0].goals, ['g1', 'g2']);
      assert.equal(proposals[0].occurrences, 4);
      writeFileSync(join(duplicateState, 'events.jsonl'), '{"version":1,');
      assert.throws(() => findImprovementProposals(duplicateState), /Incomplete event journal/);
    } finally {
      rmSync(duplicateState, { recursive: true });
    }

    for (const [counts, expected] of [[[0, -2], 0], [[0.5, 0], 0], [[5, 1], 6]] as const) {
      const ledgerState = mkdtempSync(join(tmpdir(), 'maxxing-ledger-'));
      try {
        writeFileSync(join(ledgerState, 'failures.json'), JSON.stringify({
          g1: { reason: 'shared ledger failure', count: counts[0] },
          g2: { reason: 'shared ledger failure', count: counts[1] },
        }));
        const { proposals } = findImprovementProposals(ledgerState);
        assert.equal(proposals.length, expected ? 1 : 0);
        if (expected) assert.equal(proposals[0].occurrences, expected);
      } finally {
        rmSync(ledgerState, { recursive: true });
      }
    }

    for (const [reason, visible, hidden] of [
      ['x', 'Latest recorded reason: x', undefined],
      ['failed token=abc123secret at https://user:pw@example.com/p Bearer zzz9 ghp_abcdef123',
        'Latest recorded reason: failed [redacted] at [redacted URL]', /abc123secret|user:pw|zzz9|ghp_abcdef123/],
    ] as const) {
      const reasonState = mkdtempSync(join(tmpdir(), 'maxxing-reason-'));
      try {
        writeFileSync(join(reasonState, 'failures.json'), JSON.stringify({
          g1: { reason, count: 1 }, g2: { reason, count: 1 },
        }));
        const { markdownDraft } = findImprovementProposals(reasonState).proposals[0];
        assert.ok(markdownDraft.includes(visible));
        if (hidden) assert.doesNotMatch(markdownDraft, hidden);
      } finally {
        rmSync(reasonState, { recursive: true });
      }
    }

    for (const history of [undefined, '{}']) {
      const emptyState = mkdtempSync(join(tmpdir(), 'maxxing-empty-journal-'));
      try {
        if (history) writeFileSync(join(emptyState, 'attempt-history.json'), history);
        assert.deepEqual(findImprovementProposals(emptyState).proposals, []);
        assert.deepEqual(derivePreventionTasks(emptyState), []);
        writeFileSync(join(emptyState, 'events.jsonl'), '{"version":1,');
        assert.throws(() => findImprovementProposals(emptyState), /Incomplete event journal/);
      } finally {
        rmSync(emptyState, { recursive: true });
      }
    }

    const legacyState = mkdtempSync(join(tmpdir(), 'maxxing-legacy-'));
    try {
      const signature = failureSignature('check-failed', 'shared failure');
      const row = (attempt: string, signed: boolean) => ({ attempt, strategy: 'direct', outcome: 'failed',
        category: 'check-failed', timestamp: '2026-01-01T00:00:00Z', ...(signed ? { signature } : {}) });
      const goals = [['a-signed', '1', true], ['b-legacy', '2', false]] as const;
      writeFileSync(join(legacyState, 'attempt-history.json'), JSON.stringify(Object.fromEntries(goals.map(
        ([goalId, digit, signed]) => [digit.repeat(64), { goalId,
          history: { diagnostic: 'shared failure', attempts: [row(`${goalId}-1`, signed), row(`${goalId}-2`, signed)] } }]))));
      for (const [goalId, digit] of goals) {
        const common = { goalId, contractHash: digit.repeat(64), summary: 'Fixture' };
        for (const n of ['1', '2']) {
          appendEvent(legacyState, { ...common, kind: 'attempt.started', attemptId: `${goalId}-${n}` });
          appendEvent(legacyState, { ...common, kind: 'attempt.failed', attemptId: `${goalId}-${n}`, category: 'check-failed' });
        }
      }
      const [proposal] = findImprovementProposals(legacyState).proposals;
      assert.deepEqual(proposal.retryReplay, { discoveryGoal: 'a-signed', repeated: 1, changed: 0, successesAtRisk: 0,
        unscored: 0, recommendation: 'investigate' });
      appendFileSync(join(legacyState, 'events.jsonl'), '{"version":1,');
      assert.throws(() => findImprovementProposals(legacyState), /Incomplete event journal/);
    } finally {
      rmSync(legacyState, { recursive: true });
    }

    const ambiguousState = mkdtempSync(join(tmpdir(), 'maxxing-ambiguous-'));
    try {
      const signature = failureSignature('check-failed', 'shared failure');
      const row = (attempt: string) => ({ attempt, strategy: 'direct', outcome: 'failed', category: 'check-failed',
        timestamp: '2026-01-01T00:00:00Z', signature });
      const goals = [['a', '5', ['a-1', 'a-2']], ['b', '6', ['dup', 'dup']]] as const;
      writeFileSync(join(ambiguousState, 'attempt-history.json'), JSON.stringify(Object.fromEntries(goals.map(
        ([goalId, digit, ids]) => [digit.repeat(64), { goalId, history: { attempts: ids.map(row) } }]))));
      for (const [goalId, digit, ids] of goals) {
        for (const id of ids) {
          const common = { goalId, contractHash: digit.repeat(64), summary: 'Fixture' };
          appendEvent(ambiguousState, { ...common, kind: 'attempt.started', attemptId: id });
          appendEvent(ambiguousState, { ...common, kind: 'attempt.failed', attemptId: id, category: 'check-failed' });
        }
      }
      const [proposal] = findImprovementProposals(ambiguousState).proposals;
      assert.ok(proposal.retryReplay && proposal.retryReplay.unscored > 0);
      assert.equal(proposal.retryReplay.repeated, 0);
      assert.equal(proposal.retryReplay.recommendation, 'insufficient-evidence');
    } finally {
      rmSync(ambiguousState, { recursive: true });
    }

    for (const [between, expected, other] of [
      [undefined, { repeated: 1, unscored: 0 }, undefined],
      ['approval.stale', { repeated: 0, unscored: 1 }, undefined],
      ['approval.decided', { repeated: 0, unscored: 1 }, undefined],
      ['approval.decided', { repeated: 1, unscored: 0 }, 'c'],
      ['action.applied', { repeated: 1, unscored: 0 }, 'c'],
    ] as const) {
      const interventionState = mkdtempSync(join(tmpdir(), 'maxxing-intervention-'));
      try {
        const signature = failureSignature('check-failed', 'shared failure');
        const row = (attempt: string) => ({ attempt, strategy: 'direct', outcome: 'failed', category: 'check-failed',
          timestamp: '2026-01-01T00:00:00Z', signature });
        writeFileSync(join(interventionState, 'attempt-history.json'), JSON.stringify(Object.fromEntries(['a', 'b'].map(
          (goalId, i) => [String(i + 3).repeat(64), { goalId,
            history: { attempts: [row(`${goalId}-1`), row(`${goalId}-2`)] } }]))));
        for (const [i, goalId] of ['a', 'b'].entries()) {
          const common = { goalId, contractHash: String(i + 3).repeat(64), summary: 'Fixture' };
          for (const n of ['1', '2']) {
            if (goalId === 'b' && n === '2' && between) appendEvent(interventionState, { ...common, ...(other && { goalId: other }), kind: between, attemptId: 'b-1' });
            appendEvent(interventionState, { ...common, kind: 'attempt.started', attemptId: `${goalId}-${n}` });
            appendEvent(interventionState, { ...common, kind: 'attempt.failed', attemptId: `${goalId}-${n}`, category: 'check-failed' });
          }
        }
        const [proposal] = findImprovementProposals(interventionState).proposals;
        assert.equal(proposal.retryReplay?.repeated, expected.repeated);
        assert.equal(proposal.retryReplay?.unscored, expected.unscored);
      } finally {
        rmSync(interventionState, { recursive: true });
      }
    }

    for (const [boundary, expected] of [
      [undefined, { repeated: 1, unscored: 0 }],
      ['engine.paused', { repeated: 0, unscored: 1 }],
      ['engine.draining', { repeated: 0, unscored: 1 }],
    ] as const) {
      const boundaryState = mkdtempSync(join(tmpdir(), 'maxxing-boundary-'));
      try {
        const signature = failureSignature('check-failed', 'shared failure');
        const row = (attempt: string) => ({ attempt, strategy: 'direct', outcome: 'failed', category: 'check-failed',
          timestamp: '2026-01-01T00:00:00Z', signature });
        writeFileSync(join(boundaryState, 'attempt-history.json'), JSON.stringify(Object.fromEntries(['a', 'b'].map(
          (goalId, i) => [String(i + 3).repeat(64), { goalId,
            history: { attempts: [row(`${goalId}-1`), row(`${goalId}-2`)] } }]))));
        for (const [i, goalId] of ['a', 'b'].entries()) {
          const common = { goalId, contractHash: String(i + 3).repeat(64), summary: 'Fixture' };
          for (const n of ['1', '2']) {
            appendEvent(boundaryState, { ...common, kind: 'attempt.started', attemptId: `${goalId}-${n}` });
            if (goalId === 'b' && n === '2' && boundary) appendEvent(boundaryState, { ...common, kind: boundary });
            appendEvent(boundaryState, { ...common, kind: 'attempt.failed', attemptId: `${goalId}-${n}`, category: 'check-failed' });
          }
        }
        const [proposal] = findImprovementProposals(boundaryState).proposals;
        assert.equal(proposal.retryReplay?.repeated, expected.repeated);
        assert.equal(proposal.retryReplay?.unscored, expected.unscored);
      } finally {
        rmSync(boundaryState, { recursive: true });
      }
    }

    const outcomes = new Map<string, string>();
    for (const [name, after, expected] of [
      ['control', [], 'pending'],
      ['same', [['attempt.started', 'p-2', 'a'], ['attempt.succeeded', 'p-2', 'a']], 'recovered'],
      ['again', [['attempt.started', 'p-2', 'a'], ['attempt.failed', 'p-2', 'a']], 'failed-again'],
      ['other', [['action.applied', 'p-1', 'a'], ['attempt.started', 'p-2', 'a'], ['attempt.succeeded', 'p-2', 'a']], 'interrupted'],
      ['newcontract', [['attempt.started', 'p-2', 'b'], ['attempt.succeeded', 'p-2', 'b']], 'interrupted'],
      ['restart', [['attempt.started', 'p-2', 'a'], ['engine.started', 'p-2', 'a'], ['attempt.succeeded', 'p-2', 'a']], 'interrupted'],
      ['restartfail', [['attempt.started', 'p-2', 'a'], ['engine.started', 'p-2', 'a'], ['attempt.failed', 'p-2', 'a']], 'interrupted'],
      ['predispatch', [['engine.started', 'p-2', 'a'], ['attempt.started', 'p-2', 'a'], ['attempt.succeeded', 'p-2', 'a']], 'recovered'],
      ['predispatchfail', [['engine.started', 'p-2', 'a'], ['attempt.started', 'p-2', 'a'], ['attempt.failed', 'p-2', 'a']], 'failed-again'],
      ['repeatstart', [['engine.started', 'p-2', 'a'], ['engine.started', 'p-2', 'a']], 'pending'],
    ] as const) {
      const preventionState = mkdtempSync(join(tmpdir(), 'maxxing-prevention-'));
      try {
        const common = { goalId: 'p', contractHash: 'a'.repeat(64), summary: 'Fixture' };
        appendEvent(preventionState, { ...common, kind: 'attempt.started', attemptId: 'p-1' });
        appendEvent(preventionState, { ...common, kind: 'attempt.failed', attemptId: 'p-1', category: 'check-failed' });
        appendEvent(preventionState, { ...common, kind: 'action.applied', category: 'retry', summary: 'Retry requested with guidance' });
        for (const [kind, attemptId, hash] of after) {
          appendEvent(preventionState, { ...common, contractHash: hash.repeat(64), kind, attemptId,
            ...(kind === 'action.applied' && { category: 'other', summary: 'Unrelated' }) });
        }
        const tasks = derivePreventionTasks(preventionState);
        assert.equal(tasks.length, 1);
        assert.equal(tasks[0].outcome, expected);
        outcomes.set(name, tasks[0].comparison);
      } finally {
        rmSync(preventionState, { recursive: true });
      }
    }
    assert.equal(new Set(outcomes.values()).size, 4);
    assert.equal(outcomes.get('other'), outcomes.get('newcontract'));
    assert.equal(outcomes.get('restart'), outcomes.get('other'));
    assert.equal(outcomes.get('restartfail'), outcomes.get('other'));
    assert.equal(outcomes.get('predispatch'), outcomes.get('same'));
    assert.equal(outcomes.get('predispatchfail'), outcomes.get('again'));
    assert.equal(outcomes.get('repeatstart'), outcomes.get('control'));

    let now = Date.UTC(2026, 0, 1);
    const health = openConnectivity(root, events, () => now);
    assert.equal(providerFailure('HTTP 429 Too Many Requests'), 'rate-limit');
    assert.equal(providerFailure('getaddrinfo ENOTFOUND'), 'network');
    let calls = 0;
    for (let index = 0; index < 8; index++) {
      const reject = () => health.call(route, async () => {
        calls++;
        throw new EngineFailure('rate-limit', 'Provider limited requests');
      });
      await assert.rejects(reject, /limited requests/);
      const row = read('provider-health.json').providers.copilot;
      assert.equal(row.consecutiveFailures, index + 1);
      assert.equal(row.status, index < 2 ? 'degraded' : 'down');
      assert.equal(row.lastCategory, 'rate-limit');
      assert.equal(Date.parse(row.backoffUntil) - now, Math.min(15_000 * 2 ** index, 600_000));
      await assert.rejects(reject, /cooling down/);
      assert.equal(calls, index + 1);
      now = Date.parse(row.backoffUntil);
    }
    const landed = new Set<string>();
    const writes: string[] = [];
    await runLoop([{ id: 'one', dependsOn: [] }, { id: 'two', dependsOn: [] }], {
      readLanded: () => landed,
      runGoal(id) {
        if (id === 'one') throw new EngineFailure('network', 'Offline');
        landed.add(id);
      },
      reportFailure() {},
    }, undefined, { readFailures: () => null, readState: () => undefined, writeState: file => { writes.push(file); } });
    assert.deepEqual([...landed], ['two']);
    assert.deepEqual(writes, []);
    assert.equal(await health.call(route, async () => 'ok'), 'ok');
    assert.equal(read('provider-health.json').providers.copilot.consecutiveFailures, 0);
    assert.equal(isCounted(classifyFailure(new EngineFailure('timeout', 'stalled'))), true);
    for (const category of ['budget-exhausted', 'interrupted', 'fenced', 'superseded', 'unverified-base'] as const) {
      assert.equal(isCounted(classifyFailure(new EngineFailure(category, 'fixture'))), false);
    }
    const raw = readFileSync(join(root, 'events.jsonl'), 'utf8');
    assert.doesNotMatch(raw, /fixture-private-value|Expected x/);
    const rows = raw.trim().split('\n').map(line => JSON.parse(line));
    assert.ok(rows.every(row => row.version === 1 && row.summary.length <= 240 && Date.parse(row.ts)));
    assert.equal(rows.filter(row => row.kind === 'goal.improved').length, 1);
    assert.deepEqual(rows.filter(row => row.kind === 'attempt.failed').map(row => row.category), ['check-failed', 'hung', 'check-failed']);
    assert.equal(readdirSync(root).some(name => name.endsWith('.tmp')), false);
  } finally {
    rmSync(root, { recursive: true });
  }
}
