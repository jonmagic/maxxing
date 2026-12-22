// Policy for admitting provider work from measurements supplied by a trusted host.
// Every snapshot must already account for settled consumption and for other processes;
// the pool below only serializes unreflected leases inside this process.

export type HostState = 'clear' | 'stressed' | 'unknown';

export type ResourceWindow = {
  id: string;
  remaining: number;
  reserved: number;
  cost: number;
  externalRate: number;
  resetAt: number;
};

export type ResourceInput = {
  now: number;
  validUntil: number;
  scope: string;
  host: HostState;
  windows: readonly ResourceWindow[];
  subscriptionOnly?: boolean;
  probeAllowed?: boolean;
};

export type ReleaseEvent = 'host-clear' | 'new-observation' | 'lease-settled' | 'probe-settled' | 'reset';
export type Release = { event: ReleaseEvent; at?: number };

export type ResourceDecision =
  | { action: 'admit'; reason: 'clear' | 'probe'; measured: boolean; scope: string }
  | { action: 'wait'; reason: 'machine' | 'quota' | 'forecast'; measured: true; release: Release; scope?: string; windows?: readonly string[] }
  | { action: 'observe'; reason: 'unknown'; measured: false; release: Release; scope?: string };

export type ResourceLease = { readonly decision: ResourceDecision; settle(): void };
export type ResourceAcquisition = { decision: ResourceDecision; lease?: ResourceLease };
export type ResourcePool = { acquire(input: unknown): ResourceAcquisition };

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const nonNegative = (value: unknown): value is number => finite(value) && value >= 0;

function unknown(release: Release, scope?: string): ResourceDecision {
  return { action: 'observe', reason: 'unknown', measured: false, release, ...(scope !== undefined && { scope }) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function assessResources(raw: unknown): ResourceDecision {
  if (!isRecord(raw)) return unknown({ event: 'new-observation' });
  const { now, validUntil, scope, host, windows } = raw;
  if (!finite(now) || !finite(validUntil) || typeof scope !== 'string' || scope === '' || !Array.isArray(windows)) {
    return unknown({ event: 'new-observation' });
  }
  if (validUntil <= now) return unknown({ event: 'new-observation' }, scope);
  const observation: Release = { event: 'new-observation', at: validUntil };
  if (host === 'stressed') {
    return { action: 'wait', reason: 'machine', measured: true, release: { event: 'host-clear', at: validUntil }, scope };
  }

  const counts = new Map<unknown, number>();
  for (const window of windows) if (isRecord(window)) counts.set(window.id, (counts.get(window.id) ?? 0) + 1);
  let incomplete = host !== 'clear' || windows.length === 0;
  const quota: string[] = [];
  const forecast: string[] = [];
  let quotaAt = 0;
  let forecastAt = 0;
  for (const window of windows) {
    if (!isRecord(window)) { incomplete = true; continue; }
    const { id, remaining, reserved, cost, externalRate, resetAt } = window;
    if (typeof id !== 'string' || id === '' || counts.get(id) !== 1 || !nonNegative(remaining) || !nonNegative(reserved) ||
        !finite(cost) || cost <= 0 || !nonNegative(externalRate) || !finite(resetAt) || resetAt <= now) {
      incomplete = true;
      continue;
    }
    const spare = remaining - reserved;
    if (spare < cost) { quota.push(id); quotaAt = Math.max(quotaAt, resetAt); continue; }
    if (spare - externalRate * (resetAt - now) < cost) { forecast.push(id); forecastAt = Math.max(forecastAt, resetAt); }
  }
  if (quota.length) {
    return { action: 'wait', reason: 'quota', measured: true, release: { event: 'reset', at: quotaAt }, scope, windows: quota };
  }
  if (forecast.length) {
    return { action: 'wait', reason: 'forecast', measured: true, release: { event: 'reset', at: forecastAt }, scope, windows: forecast };
  }
  if (incomplete) {
    if (host === 'clear' && windows.length === 0 && raw.subscriptionOnly === true && raw.probeAllowed === true) {
      return { action: 'admit', reason: 'probe', measured: false, scope };
    }
    return unknown(observation, scope);
  }
  return { action: 'admit', reason: 'clear', measured: true, scope };
}

export function createResourcePool(): ResourcePool {
  const leased = new Map<string, number>();
  const probes = new Set<string>();
  const key = (scope: string, id: string) => JSON.stringify([scope, id]);

  return {
    acquire(raw) {
      let input = raw;
      if (isRecord(raw) && typeof raw.scope === 'string' && Array.isArray(raw.windows)) {
        input = {
          ...raw,
          windows: raw.windows.map(window => isRecord(window) && typeof window.id === 'string' && nonNegative(window.reserved)
            ? { ...window, reserved: window.reserved + (leased.get(key(raw.scope as string, window.id)) ?? 0) } : window),
        };
      }
      const decision = assessResources(input);
      if (decision.action !== 'admit') return { decision };
      const { scope } = decision;
      const held: [string, number][] = [];
      if (decision.reason === 'probe') {
        if (probes.has(scope)) return { decision: unknown({ event: 'probe-settled' }, scope) };
        probes.add(scope);
      } else {
        for (const window of (input as ResourceInput).windows) {
          const k = key(scope, window.id);
          leased.set(k, (leased.get(k) ?? 0) + window.cost);
          held.push([k, window.cost]);
        }
      }
      let settled = false;
      return {
        decision,
        lease: {
          decision,
          settle() {
            if (settled) return;
            settled = true;
            if (decision.reason === 'probe') probes.delete(scope);
            for (const [k, cost] of held) {
              const left = (leased.get(k) ?? 0) - cost;
              if (left > 0) leased.set(k, left); else leased.delete(k);
            }
          },
        },
      };
    },
  };
}
