// Policy is evaluated by the existing worker, and again after it obtains admission.
// The caller supplies observations from pinned inputs. No text here becomes a command.
export type Observation = {
  budgetUntil?: number; held: boolean; active: boolean; approval: boolean; invalid: boolean; backoff: boolean;
  ready: number; blocked: number; escalated: number; pending: number;
  verified: boolean; unchanged: boolean; interrupted: boolean;
  emptyPasses: number; lastPass: number; failures: number; lastLaunch: number;
};
export function decide(o: Observation, now: number) {
  if (o.held) return 'hold';
  if (o.active) return 'busy';
  if (o.approval) return 'decision';
  if (o.invalid || !o.unchanged || !o.verified || o.interrupted) return 'inspect-evidence';
  if (o.backoff) return 'provider-cooldown';
  if (![o.emptyPasses,o.lastPass,o.failures,o.lastLaunch,o.ready,o.blocked,o.escalated,o.pending]
    .every(n => Number.isSafeInteger(n) && n >= 0) || Math.max(o.lastLaunch,o.lastPass) > now) return 'inspect-evidence';
  if (o.budgetUntil && now < o.budgetUntil) return 'retry-wait';
  if (o.failures >= 2) return 'inspect-recovery';
  if (o.lastLaunch && o.failures && now < o.lastLaunch + 600000) return 'retry-wait';
  // The native scheduler owns per-contract retry counts, dismissals and dependency order.
  if (o.ready) return o.failures ? 'recover' : 'dispatch';
  if (o.pending) return 'decision';
  if (o.escalated >= 3 || o.blocked) return 'inspect-recovery';
  if (o.emptyPasses >= 3) return 'rest';
  if (o.lastPass && now < o.lastPass + 600000) return 'planner-cooldown';
  return 'plan';
}

export function classify(events: {kind:string; outcome?:string; category?:string}[]) {
  // A finite run can exit 1 after useful work because a different goal remains parked.
  const advanced = events.some(e => e.kind === 'goal.landed');
  for (const e of events.toReversed()) {
    if (e.kind === 'goal.landed') return 'landed';
    if (e.kind === 'engine.paused' || e.kind === 'engine.draining') return 'wait';
    if (e.kind === 'plan.skipped' && e.category === 'budget-exhausted') return 'budget';
    if (e.kind === 'plan.finished' && e.outcome === 'finished') return 'planned';
    if (e.kind === 'plan.skipped' && ['cooldown','empty-pass-limit','escalations-pending'].includes(e.category ?? '')) return 'wait';
    // A failed sibling cannot erase a verified advance. A retry without
    // progress still needs the existing backoff and recovery ceiling.
    if (e.kind === 'plan.skipped' && e.category === 'retry-pending') return advanced ? 'landed' : 'failure';
    if (e.kind === 'health.finished' && e.outcome !== 'passed') return 'failure';
    if (['attempt.failed','goal.escalated','plan.failed','plan.finished','provider.outage'].includes(e.kind))
      return advanced ? 'landed' : 'failure';
  }
  return 'unknown';
}
