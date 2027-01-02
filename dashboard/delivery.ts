import { obstruction } from '../implementations/typescript/supervision/obstruction.ts';

const STALE_MS = 10 * 60 * 1000;
const MAX_ROWS = 2048;
const HEX = /^[0-9a-f]{40}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const STAGES = {
  private: 'Private only',
  'awaiting-integration': 'Awaiting integration',
  verified: 'Verified',
  'awaiting-publication': 'Awaiting publication',
  published: 'Published',
  blocked: 'Blocked',
} as const;
const ACTIONS = {
  observe: 'Observed', integrate: 'Integrated', verify: 'Verified', push: 'Pushed', confirm: 'Confirmed', inspect: 'Inspected',
} as const;
const REASONS = {
  approval: 'Approval required', checks: 'Checks failed', conflict: 'Merge conflict', review: 'Review required',
  hold: 'Recheck hold', policy: 'Branch policy', evidence: 'Evidence problem', transient: 'Transient failure',
  changed: 'Destination changed', exhausted: 'Attempts exhausted', unconfirmed: 'Remote not confirmed',
  prerequisites: 'Prerequisites missing', 'typescript-only': 'Original checks require Go',
} as const;
const DESTINATIONS = ['main', 'maxxing/landings'] as const;

type Stage = keyof typeof STAGES;
type Action = keyof typeof ACTIONS;
type Reason = keyof typeof REASONS;

export type DeliveryItem = {
  goalId: string; candidate: string; destination: string; landedAt: number; stage: string; lastAction: string | null;
  reason: string | null; next: string; retryAt: number; decision: boolean;
};
export type DeliveryView = {
  stale: boolean; observedAt: number; main: string; audit: string; pending: number; decisions: number; items: DeliveryItem[];
  obstacle?: { goalId:string; affected:number; landedAt:number; action:string; owner:string; next:string; check:string };
};

const dispositions = {
  goal: 'Inspect proposed goal', proposal: 'Review protected change proposal',
  evidence: 'Supply requested evidence', wait: 'Wait for changed evidence',
  interrupted: 'Inspect interrupted investigation', invalid: 'Inspect invalid reply', stale: 'Inspect changed evidence',
} as const;

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isId = (v: unknown): v is string => typeof v === 'string' && HEX.test(v);
const isKey = <T extends object>(t: T, v: unknown): v is keyof T => typeof v === 'string' && own(t, v);

function nextStep(stage: Stage, reason: Reason | null, retryAt: number): string {
  switch (reason) {
    case 'approval': case 'policy': return 'Wait for a genuine approval or branch policy decision';
    case 'checks': return 'Repair checks';
    case 'conflict': return 'Resolve conflict';
    case 'review': return 'Request fresh independent review';
    case 'exhausted': case 'evidence': return 'Investigate exhausted attempts or evidence';
    case 'typescript-only': return 'Keep blocked under the TypeScript-only instruction';
    case 'prerequisites': return 'Wait for prerequisites';
    case 'hold': return 'Wait for recheck hold';
    case 'unconfirmed': return 'Wait for remote readback';
    case 'transient': case 'changed': return 'Wait for automatic retry';
    default:
  }
  if (retryAt > 0) return 'Wait for automatic retry';
  if (stage === 'blocked') return 'Investigate exhausted attempts or evidence';
  if (stage === 'verified' || stage === 'awaiting-publication') return 'Wait for publisher';
  return 'Wait for integration';
}

// Returns null for anything missing, malformed, mismatched or unsafe.
export function projectDelivery(input: unknown, tip: string, now: number, receipt?: unknown): DeliveryView | null {
  if (!isId(tip) || !isTime(now)) return null;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const r = input as Record<string, unknown>;
  if (r.version !== 1 || r.tip !== tip || !isTime(r.observedAt) || r.observedAt > now) return null;
  if (!isId(r.main) || !isId(r.audit)) return null;
  if (!Array.isArray(r.rows) || r.rows.length < 1 || r.rows.length > MAX_ROWS) return null;

  const seen = new Set<string>();
  const items: DeliveryItem[] = [];
  let tipSeen = false;
  for (const raw of r.rows as unknown[]) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const w = raw as Record<string, unknown>;
    const { goalId, candidate, destination, landedAt, stage, lastAction, reason, retryAt, integrated, confirmed } = w;
    if (typeof goalId !== 'string' || goalId.length > 128 || !SLUG.test(goalId)) return null;
    if (!isId(candidate)) return null;
    if (typeof destination !== 'string' || !(DESTINATIONS as readonly string[]).includes(destination)) return null;
    if (!isTime(landedAt) || !isTime(retryAt)) return null;
    if (!isKey(STAGES, stage)) return null;
    if (lastAction !== null && !isKey(ACTIONS, lastAction)) return null;
    if (reason !== null && !isKey(REASONS, reason)) return null;
    if (integrated != null && !isId(integrated)) return null;
    if (confirmed != null && !isId(confirmed)) return null;
    const key = `${candidate}:${destination}`;
    if (seen.has(key)) return null;
    seen.add(key);
    if (candidate === tip) tipSeen = true;
    if (stage === 'published') {
      const observed = destination === 'main' ? r.main : r.audit;
      if (integrated == null || confirmed !== observed) return null;
      if (destination === 'maxxing/landings' && integrated !== candidate) return null;
      continue;
    }
    items.push({
      goalId, candidate: candidate.slice(0, 12), destination, landedAt, stage: STAGES[stage],
      lastAction: lastAction === null ? null : ACTIONS[lastAction as Action],
      reason: reason === null ? null : REASONS[reason as Reason],
      next: nextStep(stage, reason as Reason | null, retryAt), retryAt,
      decision: stage === 'blocked' && (reason === 'approval' || reason === 'policy'),
    });
  }
  if (!tipSeen) return null;

  items.sort((a, b) => a.landedAt - b.landedAt || (a.candidate < b.candidate ? -1 : a.candidate > b.candidate ? 1 : 0)
    || (a.destination < b.destination ? -1 : 1));
  let obstacle: DeliveryView['obstacle'];
  if (now-r.observedAt<=STALE_MS && (r.inspection!==undefined || r.rows.every(row=>row?.contractHash))) {
    try {
      const root=obstruction(input,tip,now);
      if (root) {
        const saved=receipt as {key?:unknown;kind?:unknown}|undefined;
        const kind=saved?.key===root.key && isKey(dispositions,saved.kind) ? saved.kind : undefined;
        const decision=root.reason==='policy'||root.reason==='approval';
        obstacle={goalId:root.goalId,affected:root.affected,landedAt:root.landedAt,
          action:ACTIONS[root.lastAction as Action],check:root.check==='unspecified'?root.reason:root.check,
          owner:decision?'Project owner':kind && kind!=='wait'?'Delivery operator':'MAXXING',
          next:decision?'Await policy decision':kind?dispositions[kind]:'Check planning eligibility'};
      }
    } catch {return null;}
  }
  return {
    ...(obstacle && {obstacle}),
    stale: now - r.observedAt > STALE_MS, observedAt: r.observedAt, main: r.main.slice(0, 12), audit: r.audit.slice(0, 12),
    pending: items.length, decisions: items.filter((i) => i.decision).length, items,
  };
}
