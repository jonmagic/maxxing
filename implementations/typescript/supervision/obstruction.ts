import { createHash } from 'node:crypto';

export type Obstruction = {
  key: string;
  candidate: string;
  goalId: string;
  landedAt: number;
  destinations: string[];
  reason: string;
  lastAction: string;
  check: string;
  affected: number;
  followers: string[];
  policyHolds: number;
  independent: number;
};

const AUDIT = 'maxxing/landings';
const SOURCE = 'inspect-source';
const POLICY = 'retain-typescript-only-until-replacement-contract';
const PREREQUISITES = 'await-verified-prerequisites';
const STAGES = ['private', 'awaiting-integration', 'verified', 'awaiting-publication', 'published', 'blocked'] as const;
const ACTIONS = ['observe', 'integrate', 'verify', 'push', 'confirm', 'inspect'] as const;
const STOPS = ['approval', 'checks', 'conflict', 'review', 'policy', 'evidence', 'exhausted'] as const;
const WAITS = ['hold', 'transient', 'unconfirmed', 'changed', 'typescript-only', 'prerequisites'] as const;
const NEXT = ['integrate', 'publish', 'confirm', 'none', 'reintegrate', 'retry', 'await-group', 'request-approval',
  'fix-checks', 'resolve-conflict', 'address-review', 'wait-for-release', 'review-policy', 'inspect', 'inspect-proof',
  'inspect-rollback', 'review-divergent-integration', 'review-changed-destination', SOURCE, POLICY, PREREQUISITES] as const;
const CHECKS = ['change-set', 'review', 'parent', 'metadata', 'scope', 'patch-proof', 'privacy'] as const;

const oid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const code = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (values as readonly string[]).includes(value);

function requireReport(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid delivery report');
}

function record(value: unknown): Record<string, unknown> {
  requireReport(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

export function obstruction(report: unknown, tip: string, now: number): Obstruction | null {
  const r = record(report);
  const { observedAt, main, audit, rows } = r;
  requireReport(oid(tip) && time(now) && r.version === 1 && r.tip === tip &&
    (r.unavailable === undefined || r.unavailable === false) && time(observedAt) && observedAt > 0 &&
    observedAt <= now && now - observedAt <= 600_000 && oid(main) && oid(audit) &&
    Array.isArray(rows) && rows.length > 0 && rows.length <= 2048);

  const identities = new Map<string, { identity: string; destination: string }>();
  const pairs = new Set<string>();
  const policyHolds = new Set<string>();
  const stops: { candidate: string; goalId: string; landedAt: number; destination: string;
    reason: typeof STOPS[number]; lastAction: typeof ACTIONS[number]; source: boolean; rollback:boolean }[] = [];
  for (const raw of rows as unknown[]) {
    const { candidate, goalId, contractHash, attemptId, destination, landedAt, stage, lastAction,
      reason, next, attempts, retryAt, base, integrated, confirmed } = record(raw);
    requireReport(oid(candidate) && typeof goalId === 'string' && goalId.length <= 128 &&
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(goalId) && typeof contractHash === 'string' && /^[a-f0-9]{64}$/.test(contractHash) &&
      typeof attemptId === 'string' && /^[a-f0-9]{32}$/.test(attemptId) && (destination === 'main' || destination === AUDIT) &&
      time(landedAt) && landedAt <= now && time(attempts) && time(retryAt) && code(STAGES, stage) &&
      code(ACTIONS, lastAction) && (code(NEXT, next) || (reason==='approval' && typeof next==='string' && next.length>0)) &&
      (reason === null || code(STOPS, reason) || code(WAITS, reason)) &&
      [base, integrated, confirmed].every(value => value === undefined || oid(value)) &&
      (destination !== AUDIT || integrated === undefined || integrated === candidate));

    const identity = JSON.stringify([goalId, contractHash, attemptId, landedAt]);
    const peer = identities.get(candidate);
    requireReport(!peer || (peer.identity === identity && peer.destination !== destination && !pairs.has(candidate)));
    if (peer) pairs.add(candidate);
    else identities.set(candidate, { identity, destination });

    requireReport((next === POLICY) === (reason === 'typescript-only') &&
      (next === PREREQUISITES) === (reason === 'prerequisites'));
    if (stage === 'published') {
      requireReport(lastAction === 'confirm' && reason === null && next === 'none' && oid(integrated) &&
        confirmed === (destination === 'main' ? main : audit) && attempts === 0 && retryAt === 0);
      continue;
    }
    requireReport(confirmed === undefined && next !== 'none' &&
      ((next !== SOURCE && next !== 'inspect-rollback') || (stage === 'blocked' && reason === 'review')));
    if (reason === 'typescript-only' || reason === 'prerequisites') {
      requireReport(stage === 'blocked' && destination === 'main');
      if (reason === 'typescript-only') policyHolds.add(candidate);
    }
    if (stage !== 'blocked') {
      requireReport(reason === null || code(['transient', 'unconfirmed', 'changed'], reason));
      continue;
    }
    requireReport(code(STOPS, reason) || code(WAITS, reason));
    if (code(STOPS, reason)) stops.push({ candidate, goalId, landedAt, destination, reason, lastAction,
      source: next === SOURCE, rollback:next==='inspect-rollback' });
  }
  requireReport(pairs.size === identities.size && pairs.has(tip));

  stops.sort((a, b) => a.landedAt - b.landedAt || a.candidate.localeCompare(b.candidate) ||
    Number(b.source) - Number(a.source) || a.destination.localeCompare(b.destination));
  const source = stops.find(stop => stop.source);
  let sourceCheck: string = 'source-unknown';
  if (Object.hasOwn(r, 'inspection')) {
    const inspection = record(r.inspection);
    requireReport(source && inspection.candidate === source.candidate && code(CHECKS, inspection.check));
    sourceCheck = inspection.check;
  }
  if (stops.length === 0) return null;

  // Later source rows inherit the prefix stop. Any separate destination stop
  // on those candidates remains eligible as a direct obstruction.
  const direct = stops.filter(stop => !stop.source || stop.candidate === source?.candidate);
  const root = direct[0]!;
  const { candidate, goalId, landedAt, reason, lastAction } = root;
  const matches = (stop: typeof root) => stop.candidate === candidate && stop.source === root.source && stop.rollback===root.rollback &&
    stop.reason === reason && stop.lastAction === lastAction;
  const destinations = direct.filter(matches).map(stop => stop.destination).sort();
  // The reversal itself has no delivery rows. Its withdrawn parent carries
  // the explicit stop, even when it was inside the prior inspected prefix.
  const check = root.rollback ? 'rollback' : root.source ? sourceCheck : 'unspecified';
  const key = createHash('sha256').update(JSON.stringify([candidate, goalId, destinations, reason, lastAction, check])).digest('hex');
  const followers = new Map<string, string>();
  if (root.source) {
    for (const stop of stops) {
      if (stop.source && stop.candidate !== candidate) followers.set(stop.candidate, stop.goalId);
    }
  }
  return { key, candidate, goalId, landedAt, destinations, reason, lastAction, check, affected: followers.size + 1,
    followers: [...new Set(followers.values())].slice(0, 8), policyHolds: policyHolds.size,
    independent: new Set(direct.filter(stop => !matches(stop)).map(stop => stop.candidate)).size };
}
