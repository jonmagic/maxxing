import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readLocalState, sanitizeSummary, writeAtomic, type AttemptEvents, type EngineEvents, type Strategy } from './native_events.ts';

const uncounted = ['provider-outage', 'rate-limit', 'network', 'budget-exhausted', 'interrupted',
  'fenced', 'superseded', 'unverified-base'] as const;
const counted = ['check-failed', 'review-rejected', 'review-invalid', 'health-failed', 'protected-path',
  'no-change', 'hung', 'livelock', 'timeout', 'rebase-conflict', 'patch-failed', 'oscillation', 'operator-rejected', 'landed-reversal'] as const;
export type FailureCategory = typeof uncounted[number] | typeof counted[number];
export const isCounted = (category: FailureCategory) => counted.some(value => value === category);
export const failureMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export class EngineFailure extends Error {
  readonly category: FailureCategory;
  constructor(category: FailureCategory, message: string, cause?: unknown) {
    super(message, { cause });
    this.category = category;
  }
}

export class BudgetExhausted extends EngineFailure {
  readonly retryAt?: number;
  constructor(retryAt?: number) {
    super('budget-exhausted', 'Codex build allowance exhausted for the rolling 24-hour window');
    this.retryAt = retryAt;
  }
}

// A failed repair can leave two distinct facts: a rejected candidate spent
// one dispatch, while the provider or budget now determines when to wake.
export class DeferredRepair extends EngineFailure {
  readonly candidate: unknown;
  constructor(candidate: unknown, interruption: unknown) {
    super(classifyFailure(interruption), failureMessage(interruption), interruption);
    this.candidate = candidate;
  }
}

export function classifyFailure(error: unknown): FailureCategory {
  if (error instanceof Error && 'category' in error) {
    const category = [...counted, ...uncounted].find(value => value === error.category);
    if (category) return category;
  }
  const message = failureMessage(error);
  if (/^(?:Native inference failed|Provider unavailable)/i.test(message)) return 'provider-outage';
  if (/repair stalled/i.test(message)) return 'oscillation';
  if (/^Queue lock failed \(75\)$/.test(message)) return 'fenced';
  if (/^(?:EAI_AGAIN|ECONNRESET|ENETUNREACH)\b/.test(message)) return 'network';
  if (/rebase conflict/i.test(message)) return 'rebase-conflict';
  if (/staged target tree differs from pinned base|changed before CAS|stale main|replay pin changed|planner pass became stale/i.test(message)) return 'superseded';
  if (/protected path|unauthorized (?:edit|path)|out-of-scope path|outside editable/i.test(message)) return 'protected-path';
  if (/no (?:content |effective )?(?:changes?|edits)|empty patch|unchanged tree/i.test(message)) return 'no-change';
  if (/invalid independent verdict/i.test(message)) return 'review-invalid';
  if (/review rejected/i.test(message)) return 'review-rejected';
  if (/health rejected|replay gate rejected/i.test(message)) return 'health-failed';
  if (/checks rejected|deterministic gate rejected/i.test(message)) return 'check-failed';
  return 'patch-failed';
}

export function boundDiagnostic(text: string, limit = 1000): string {
  return boundDiagnosticWithPrefix(text, limit, Math.min(256, Math.floor(limit / 3)));
}

function boundDiagnosticWithPrefix(text: string, limit: number, head: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  const marker = '[truncated]';
  let end = head;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  let start = bytes.length - (limit - end - marker.length);
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return bytes.toString('utf8', 0, end) + marker + bytes.toString('utf8', start);
}

export const canRepairCandidate = (category: FailureCategory) =>
  ['check-failed', 'review-rejected', 'hung', 'livelock', 'timeout', 'no-change'].includes(category);

export function failureSignature(category: string, diagnostics: string): string {
  const normalized = diagnostics.toLowerCase()
    .replace(/\b[0-9a-f]{7,64}\b/g, value =>
      value.length === 40 || value.length === 64 || (/[0-9]/.test(value) && /[a-f]/.test(value)) ? '<sha>' : value)
    .replace(/\b\d{4}-\d{2}-\d{2}(?:t\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:\d{2})?)?\b/g, '<time>')
    .replace(/(?:\/private)?\/(?:tmp|var\/folders)\/[^\s"']*?\/maxxing-[a-z0-9-]*[a-z0-9]{6}\b/g, '<scratch>')
    .replace(/(?:\/private)?\/tmp\/[^\s"'\\]+/g, '<scratch>')
    .replace(/\b(maxxing-(?:[a-z]+-)+)[a-z0-9]{6}\b/g, '$1<scratch>')
    .replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(`${category}\0${normalized}`).digest('hex');
}

export type AttemptRecord = {
  attempt: string; strategy: Strategy; outcome: 'failed' | 'succeeded'; category?: FailureCategory;
  timestamp: string; signature?: string; tree?: string;
};
type History = { attempts: AttemptRecord[]; total?: number; diagnostic?: string };

export function nextStrategy(history: readonly AttemptRecord[]): Strategy {
  const failures = history.slice(history.findLastIndex(row => row.outcome === 'succeeded') + 1)
    .filter(row => row.outcome === 'failed' && row.category && isCounted(row.category));
  const last = failures.at(-1);
  if (!last) return 'direct';
  if (['hung', 'livelock', 'timeout', 'no-change'].includes(last.category!) ||
      (last.signature && failures.slice(0, -1).some(row => row.signature === last.signature))) return 'alternative';
  return 'diagnose';
}

export function oscillates(history: readonly AttemptRecord[]): boolean {
  const [a, b, c] = history.slice(history.findLastIndex(row => row.outcome === 'succeeded') + 1)
    .filter(row => row.outcome === 'failed' && row.category && isCounted(row.category)).slice(-3);
  return Boolean(a && b && c && (
    (a.tree && b.tree && a.tree !== b.tree && a.tree === c.tree) ||
    (a.signature && b.signature && a.signature !== b.signature && a.signature === c.signature)));
}

export function strategyInstruction(strategy: Strategy): string | undefined {
  if (strategy === 'diagnose') return 'Diagnose the previous failure. Check baseline behavior before modifying tests. Do not weaken tests to accommodate unrelated failures.';
  if (strategy === 'alternative') return 'Try a smaller, materially different approach. Do not run long-running commands or watch mode. Check baseline behavior before modifying tests; never weaken unrelated tests.';
}

function privateDirectory(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('Unsafe resilience state directory');
  }
  return path;
}

export function evidenceDirectory(stateDir: string, attempt: string): string | undefined {
  if (!/^[a-f0-9]{32}$/.test(attempt)) return;
  const root = join(stateDir, 'evidence');
  const folder = join(root, attempt);
  for (const directory of [root, folder]) {
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('Unsafe attempt evidence directory');
  }
  return folder;
}

function planningEvidence(stateDir: string, row: AttemptRecord) {
  const { attempt, category, signature } = row;
  const summary = { attempt, category, signature };
  const folder = evidenceDirectory(stateDir, attempt);
  if (!folder) return summary;
  const reply = readLocalState(join(folder, 'builder-reply.txt'));
  if (reply !== undefined) {
    const tools = [...reply.matchAll(/<invoke\s+name=["'](glob|grep|bash|view|edit|create|apply_patch)["']/g)];
    return { ...summary, stage: 'builder reply rejected before checks', capturedBytes: Buffer.byteLength(reply),
      shape: tools.length ? 'tool invocation in patch reply' : 'invalid edit proposal',
      tools: [...new Set(tools.map(match => match[1]))] };
  }
  const gate = readLocalState(join(folder, 'gate.json'));
  if (!gate) return summary;
  try {
    const results: unknown = JSON.parse(gate).results;
    if (!Array.isArray(results)) throw new Error('Invalid gate evidence');
    const failed = results.find(result => result.passed === false);
    const tail = (stream: string) => {
      if (typeof stream !== 'string') throw new Error('Invalid gate evidence');
      return sanitizeSummary(Buffer.from(stream, 'base64').toString('utf8'), 'tail');
    };
    return { ...summary, gate: failed ? { termination: typeof failed.termination === 'string' ? sanitizeSummary(failed.termination, 'tail') : undefined,
      exitCode: typeof failed.exitCode === 'number' ? failed.exitCode : undefined,
      stdout: tail(failed.stdout), stderr: tail(failed.stderr) } : 'passed' };
  } catch {
    return { ...summary, gate: 'unreadable' };
  }
}

export type PlanningEvidence = readonly ReturnType<typeof planningEvidence>[];

export function openFailureHistory(stateDir: string, events: EngineEvents) {
  const ledger = join(stateDir, 'attempt-history.json');
  const load = (): Record<string, { goalId: string; history: History }> => JSON.parse(readLocalState(ledger) ?? '{}');
  const save = (path: string, value: unknown) => writeAtomic(path, JSON.stringify(value, null, 2) + '\n');
  return {
    read(contractHash: string): History {
      return load()[contractHash]?.history ?? { attempts: [] };
    },
    evidence(contractHash: string) {
      const history = load()[contractHash]?.history;
      return history?.attempts.filter(row => row.outcome === 'failed').slice(-2).map(row => planningEvidence(stateDir, row));
    },
    record(goalId: string, contractHash: string, row: AttemptRecord, diagnostics?: string) {
      const records = load();
      const previous = records[contractHash]?.history ?? { attempts: [] };
      const attempts = [...previous.attempts, row].slice(-16);
      delete records[contractHash];
      records[contractHash] = { goalId, history: { attempts, total: (previous.total ?? previous.attempts.length) + 1,
        diagnostic: row.outcome === 'succeeded' ? undefined :
          diagnostics && row.category && isCounted(row.category) ? boundDiagnostic(diagnostics) : previous.diagnostic } };
      save(ledger, Object.fromEntries(Object.entries(records).slice(-128)));
      if (row.signature && row.category && isCounted(row.category)) {
        const goals = new Set(Object.values(records).filter(({ history }) =>
          history.attempts.some(attempt => attempt.signature === row.signature)).map(record => record.goalId));
        if (goals.size >= 2) {
          const id = `improve-${row.signature.slice(0, 20)}`;
          const directory = privateDirectory(join(stateDir, 'improvements'));
          const path = join(directory, `${id}.json`);
          if (readLocalState(path) === undefined && readdirSync(directory).filter(name => /^improve-[a-f0-9]{20}\.json$/.test(name)).length < 128) {
            save(path, { id, signature: row.signature, category: row.category, goals: [...goals].slice(0, 8),
              nextActions: ['Identify the shared root cause', 'Add an executable guardrail', 'Document the rule briefly'] });
            events.emit({ kind: 'goal.improved', goalId: id, category: row.category, summary: 'Recorded a recurring failure improvement candidate' });
          }

        }
      }
    },
    escalate(goalId: string, contractHash: string | undefined, category?: FailureCategory) {
      if (!/^[a-z0-9][a-z0-9_.-]{0,255}$/i.test(goalId)) throw new Error('Invalid escalation goal ID');
      // On restart, reconcile a durable final charge whose repair was
      // interrupted before the incident could be written. Do this only once.
      const directory = privateDirectory(join(stateDir, 'escalations'));
      if (!category && readLocalState(join(directory, `${goalId}.json`)) !== undefined) return;
      const attempts = Object.entries(load()).filter(([hash, entry]) => contractHash ? hash === contractHash : entry.goalId === goalId)
        .flatMap(([, entry]) => entry.history.attempts).sort((a, b) => a.timestamp.localeCompare(b.timestamp)).slice(-16);
      const actions = ['Clarify the contract', 'Retry with guidance', 'Dismiss'];
      category ??= attempts.findLast(row => row.category && isCounted(row.category))?.category ?? 'interrupted';
      save(join(directory, `${goalId}.json`), { goalId, contractHash, category, attempts, actions });
      const rows = attempts.map(row => `| ${row.attempt} | ${row.strategy} | ${row.outcome} | ${row.category ?? '-'} | ${row.timestamp} |`);
      writeAtomic(join(directory, `${goalId}.md`), [`# Goal ${goalId}`, '', `Parked: ${category}`, '',
        '| Attempt | Strategy | Outcome | Category | Timestamp |', '|---|---|---|---|---|', ...rows, '',
        '## Evidence', '',
        ...attempts.map(row => `- ${row.attempt}: ${row.signature ? `signature ${row.signature}, ` : ''}evidence/${row.attempt}`), '',
        '## Next steps', '',
        `- \`retry ${stateDir} ${goalId}\``, `- \`dismiss ${stateDir} ${goalId}\``, '',
        ...actions.map(action => `- ${action}`), ''].join('\n'));
      for (const kind of ['goal.parked', 'goal.escalated'] as const) {
        events.emit({ kind, goalId, contractHash, category, summary: 'Goal needs operator guidance' });
      }
    },
  };
}

export type AttemptState = { events?: EngineEvents; history?: ReturnType<typeof openFailureHistory> };

export function goalAttempts(state: AttemptState, goalId: string, contractHash: string, baseCommit: string, onCounted?: (error: unknown) => void) {
  const prior = state.history?.read(contractHash);
  let number = prior?.total ?? 0;
  let history = prior?.attempts ?? [];
  let diagnostic = prior?.diagnostic;
  // Dispatch-local only. A later outage must never recharge a previous run.
  let countedFailure: unknown;
  let active: { id: string; strategy: Strategy; events?: AttemptEvents } | undefined;
  return {
    dispatchFailure(error: unknown) {
      return countedFailure !== undefined && !isCounted(classifyFailure(error))
        ? new DeferredRepair(countedFailure, error) : error;
    },
    strategy: () => nextStrategy(history),
    previous: () => history.at(-1),
    diagnostic: () => {
      const latest = history.at(-1);
      if (latest?.outcome !== 'failed' || latest.category !== 'patch-failed') return diagnostic;
      if (diagnostic === 'Invalid target edit path') {
        return 'Invalid target edit path. Every edit needs its own string path, even for repeated edits to the same file.';
      }
      return diagnostic === 'Builder reply rejected before checks: Invalid native contract: trailing JSON data'
        ? `${diagnostic}. Return one JSON object with one edits array. Stop at the closing brace. Do not append explanations or a corrected patch.`
        : diagnostic;
    },
    begin(id: string, strategy: Strategy, route: { provider: string; model: string }) {
      if (active) throw new Error('Previous attempt is still active');
      const sink = state.events as { begin?: unknown; emit?: unknown } | null | undefined;
      const attemptNumber = ++number;
      const started = typeof sink?.begin === 'function' && typeof sink.emit === 'function' ? state.events!.begin({
        goalId, contractHash, baseCommit, attemptId: id, attemptNumber,
        strategy, phase: 'preparing', ...route,
      }) : undefined;
      const shape = started as unknown as Record<string, unknown> | null | undefined;
      const valid = ['phase', 'emit', 'close'].every(key => typeof shape?.[key] === 'function');
      active = { id, strategy, events: valid ? started : undefined };
      active.events?.phase('building');
    },
    current: () => active?.events,
    fail(error: unknown, tree?: string) {
      if (!active) return;
      const { id, strategy, events } = active;
      const category = classifyFailure(error);
      const raw = failureMessage(error);
      const bounded = boundDiagnostic(raw);
      const message = category === 'check-failed' && raw.startsWith('Target checks rejected the candidate: {"args":')
        ? boundDiagnosticWithPrefix(raw, 1000, 600) : bounded;
      const row: AttemptRecord = { attempt: id, strategy, outcome: 'failed', category, tree,
        timestamp: new Date().toISOString(), signature: failureSignature(category, bounded) };
      try {
        if (countedFailure === undefined && isCounted(category)) onCounted?.(error);
        events?.emit({ kind: 'attempt.failed', outcome: 'failed', category, summary: `Attempt failed: ${category}` });
        state.history?.record(goalId, contractHash, row, message);
        history = [...history, row].slice(-16);
        if (isCounted(category)) {
          countedFailure = error;
          diagnostic = message;
        }
        if (category !== 'oscillation' && oscillates(history)) {
          throw new EngineFailure('oscillation', 'Repair stalled: failure or candidate oscillates', error);
        }
      } finally {
        active = undefined;
        events?.close();
      }
    },
    succeed(commit: string) {
      if (!active) throw new Error('No active attempt to complete');
      const { id, strategy, events } = active;
      try {
        state.history?.record(goalId, contractHash, { attempt: id, strategy,
          outcome: 'succeeded', timestamp: new Date().toISOString() });
        events?.emit({ kind: 'attempt.succeeded', outcome: 'succeeded', commit, summary: 'Attempt succeeded' });
        events?.emit({ kind: 'goal.landed', outcome: 'landed', commit, summary: 'Verified goal landed' });
      } finally {
        active = undefined;
        events?.close();
      }
    },
  };
}
