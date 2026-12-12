import { planProposals, type PlanResult, type ProposedGoal } from './native_planner.ts';

export type PassView = { ambitionHash: string; landingTip: string };
export type PassSettings = { cooldownMs: number; emptyPassLimit: number };
export type PassRecord = { ambitionHash: string; landingTip: string; finishedAt: number; emptyPasses: number };

export type PassDecision =
  | { allowed: true }
  | { allowed: false; reason: 'empty-pass-limit' }
  | { allowed: false; reason: 'cooldown'; wakeAt: number };

export type PassOutcome =
  | { kind: 'stale' }
  | { kind: 'invalid' }
  | { kind: 'empty'; reason: string }
  | { kind: 'proposed'; goals: [ProposedGoal] | [ProposedGoal, ProposedGoal] };

function matches(a: PassView, b: PassView): boolean {
  return a.ambitionHash === b.ambitionHash && a.landingTip === b.landingTip;
}

function nonnegative(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function invalidInput(): never {
  throw new Error('Invalid planner pass input');
}

export function passAllowed(last: PassRecord | null, view: PassView, now: number, settings: PassSettings): PassDecision {
  const { cooldownMs, emptyPassLimit } = settings;
  if (!nonnegative(cooldownMs) || !nonnegative(now) ||
      !Number.isSafeInteger(emptyPassLimit) || emptyPassLimit <= 0 ||
      (last !== null && (!nonnegative(last.finishedAt) || !nonnegative(last.emptyPasses)))) invalidInput();
  if (last === null) return { allowed: true };
  if (matches(last, view) && last.emptyPasses >= emptyPassLimit) {
    return { allowed: false, reason: 'empty-pass-limit' };
  }
  const wakeAt = last.finishedAt + cooldownMs;
  if (now < wakeAt) return { allowed: false, reason: 'cooldown', wakeAt };
  return { allowed: true };
}

export function settlePass(before: PassView, after: PassView, raw: string, existingIds: ReadonlySet<string>,
  decode: (raw: string, ids: ReadonlySet<string>) => PlanResult = planProposals): PassOutcome {
  if (!matches(before, after)) return { kind: 'stale' };
  let reply: ReturnType<typeof planProposals>;
  try {
    reply = decode(raw, existingIds);
  } catch {
    return { kind: 'invalid' };
  }
  if ('reason' in reply) return { kind: 'empty', reason: reply.reason };
  return { kind: 'proposed', goals: reply.goals };
}

export function recordPass(last: PassRecord | null, before: PassView, outcome: PassOutcome, now: number): PassRecord {
  if (!nonnegative(now) || (last !== null && !nonnegative(last.emptyPasses))) invalidInput();
  const carried = last !== null && matches(last, before) ? last.emptyPasses : 0;
  // A proposal is not progress until admission makes work runnable.
  const emptyPasses = outcome.kind === 'stale' ? carried : carried + 1;
  return { ambitionHash: before.ambitionHash, landingTip: before.landingTip, finishedAt: now, emptyPasses };
}
