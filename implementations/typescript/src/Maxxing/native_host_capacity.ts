// Host capacity policy. Pure decision code: no I/O, probes, clocks or processes.
// The trusted outer worker samples the machine, owns every process, lease, provider limit
// and exclusive job, and calls planHost with fresh evidence each time.
//
// Projection: headroom is what is available now after existing consumption and operator
// reserves. pending is committed demand not yet visible in headroom and is subtracted
// exactly once per dimension (cpu, memory, disk independently; utilization and load are
// never summed). Each admitted job subtracts its measured incremental cost from the
// remainder; a job fits only if every dimension fits. Costs of zero are allowed.
// Fairness: eligible nonexclusive jobs are considered by descending age, ties by input
// order. A job that does not fit is skipped (and reported) so smaller, younger jobs may
// use the remainder; skipped aged jobs gain priority as capacity frees. Callers that
// need strict head-of-line protection must reserve through pending or headroom.
// Cold start: there is no built-in slot count or threshold. Without a measurement the
// caller must supply a conservative cost; estimateStageCost learns per-stage costs from
// observed workload (per-dimension maximum, so slow or heavy checks stay conservative)
// and returns undefined until a stage has been observed.
// Recovery: nothing is remembered. New starts are suppressed while evidence is stale or
// malformed, kernel pressure or thermal throttling is present, or interactive latency
// exceeds its budget; the next fresh healthy sample admits immediately. Existing work
// is never suspended here. Host results never override a provider wait or stop.
//
// Needs live calibration: how the worker measures headroom and incremental cost per
// stage, sampling freshness (validUntil) windows, latency budgets, whether warning
// pressure should be tolerated on a given platform, and head-of-line starvation under
// real queues.

import { assessResources, type ResourceDecision } from './native_resources.ts';

export type Pressure = 'normal' | 'warning' | 'critical';
export type Thermal = 'normal' | 'throttled';
export type Demand = { cpu: number; memory: number; disk: number };
export type ReadyJob = { id: string; ageMs: number; cost: Demand; exclusive: boolean; eligible: boolean };

export type HostInput = {
  now: number;
  validUntil: number;
  pressure: Pressure;
  thermal: Thermal;
  interactive: boolean;
  latencyMs: number;
  latencyBudgetMs: number;
  headroom: Demand;
  pending: Demand;
  ready: readonly ReadyJob[];
};

export type HostReason = 'admit' | 'none-ready' | 'busy' | 'no-fit' | 'stale' | 'malformed' | 'pressure' | 'thermal' | 'latency';
export type Exclusion = { id: string; why: 'ineligible' | 'exclusive' | 'invalid' | 'duplicate' | 'over-size' };
export type HostPlan = {
  start: string[];
  reason: HostReason;
  excluded: Exclusion[];
  remaining?: Demand;
};

const DIMS = ['cpu', 'memory', 'disk'] as const;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const nonNegative = (v: unknown): v is number => finite(v) && v >= 0;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isDemand = (v: unknown): v is Demand => isRecord(v) && DIMS.every(d => nonNegative(v[d]));

function stop(reason: HostReason, excluded: Exclusion[] = []): HostPlan {
  return { start: [], reason, excluded };
}

export function planHost(raw: unknown): HostPlan {
  if (!isRecord(raw)) return stop('malformed');
  const { now, validUntil, pressure, thermal, interactive, latencyMs, latencyBudgetMs, headroom, pending, ready } = raw;
  if (!finite(now) || !finite(validUntil) || !['normal', 'warning', 'critical'].includes(pressure as string) ||
      !['normal', 'throttled'].includes(thermal as string) || typeof interactive !== 'boolean' ||
      !nonNegative(latencyMs) || !nonNegative(latencyBudgetMs) || !isDemand(headroom) || !isDemand(pending) ||
      !Array.isArray(ready)) {
    return stop('malformed');
  }
  if (validUntil <= now) return stop('stale');
  if (pressure !== 'normal') return stop('pressure');
  if (thermal !== 'normal') return stop('thermal');
  if (latencyMs > latencyBudgetMs) return stop('latency');

  const remaining: Demand = {
    cpu: headroom.cpu - pending.cpu,
    memory: headroom.memory - pending.memory,
    disk: headroom.disk - pending.disk,
  };
  const excluded: Exclusion[] = [];
  const counts = new Map<unknown, number>();
  for (const job of ready) if (isRecord(job)) counts.set(job.id, (counts.get(job.id) ?? 0) + 1);

  const candidates: { id: string; ageMs: number; cost: Demand; index: number }[] = [];
  ready.forEach((job, index) => {
    if (!isRecord(job) || typeof job.id !== 'string' || job.id === '' || !nonNegative(job.ageMs) || !isDemand(job.cost) ||
        typeof job.exclusive !== 'boolean' || typeof job.eligible !== 'boolean') {
      excluded.push({ id: isRecord(job) && typeof job.id === 'string' ? job.id : `#${index}`, why: 'invalid' });
      return;
    }
    if (counts.get(job.id)! > 1) { excluded.push({ id: job.id, why: 'duplicate' }); return; }
    if (job.exclusive) { excluded.push({ id: job.id, why: 'exclusive' }); return; }
    if (!job.eligible) { excluded.push({ id: job.id, why: 'ineligible' }); return; }
    candidates.push({ id: job.id, ageMs: job.ageMs, cost: job.cost, index });
  });
  candidates.sort((a, b) => b.ageMs - a.ageMs || a.index - b.index);

  // Over-committed pending demand leaves nothing to start.
  if (DIMS.some(d => remaining[d] < 0)) {
    return { ...stop('busy', excluded), remaining };
  }
  const start: string[] = [];
  for (const c of candidates) {
    if (DIMS.every(d => c.cost[d] <= remaining[d])) {
      for (const d of DIMS) remaining[d] -= c.cost[d];
      start.push(c.id);
    } else {
      excluded.push({ id: c.id, why: 'over-size' });
    }
  }
  const reason: HostReason = start.length ? 'admit' : candidates.length ? 'no-fit' : 'none-ready';
  return { start, reason, excluded, remaining };
}

// Conservative per-stage estimate from observed incremental demand samples.
export function estimateStageCost(samples: readonly unknown[]): Demand | undefined {
  let out: Demand | undefined;
  for (const s of samples) {
    if (!isDemand(s)) continue;
    out = out
      ? { cpu: Math.max(out.cpu, s.cpu), memory: Math.max(out.memory, s.memory), disk: Math.max(out.disk, s.disk) }
      : { cpu: s.cpu, memory: s.memory, disk: s.disk };
  }
  return out;
}

export type ManagedBuildPlan = {
  start: string[];
  reason: HostReason | 'provider';
  host: HostPlan;
  provider: ResourceDecision;
};

// Starts require both the host plan and the provider decision to allow it; either can stop.
export function planManagedBuild(host: unknown, provider: unknown): ManagedBuildPlan {
  const hostPlan = planHost(host);
  const decision = assessResources(provider);
  if (decision.action !== 'admit') return { start: [], reason: 'provider', host: hostPlan, provider: decision };
  return { start: hostPlan.start, reason: hostPlan.reason, host: hostPlan, provider: decision };
}
