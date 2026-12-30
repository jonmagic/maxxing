export type DeliveryStage = 'private' | 'awaiting-integration' | 'verified' | 'awaiting-publication' | 'published' | 'blocked';
export type BlockCode = 'approval' | 'checks' | 'conflict' | 'review' | 'hold' | 'policy' | 'evidence';
export type DeliveryReason = 'none' | 'stale-remote' | 'transient-failure' | 'exhausted' | BlockCode;
export type DeliveryAction = 'save' | 'observe' | 'integrate' | 'push' | 'confirm';

export interface DeliveryItem {
  goalId: string;
  contractHash: string;
  attemptId: string;
  candidate: string;
  destination: string;
  landedAt: number;
}

export interface DeliveryRow extends DeliveryItem {
  stage: DeliveryStage;
  lastAction: DeliveryAction;
  reason: DeliveryReason;
  next: string;
  attempts: number;
  retryAt: number;
  base?: string;
  integrated?: string;
  confirmed?: string;
}

export interface DeliveryIo {
  save(row: DeliveryRow): Promise<void>;
  remote(): Promise<string>;
  contains(remote: string, integrated: string): Promise<boolean>;
  integrate(base: string): Promise<{ integrated: string } | { blocked: string }>;
  push(base: string, integrated: string): Promise<{ blocked: string } | void>;
}

const stages = ['private', 'awaiting-integration', 'verified', 'awaiting-publication', 'published', 'blocked'];
const blockNext: Record<BlockCode, string> = {
  approval: 'request-approval',
  checks: 'fix-checks',
  conflict: 'resolve-conflict',
  review: 'address-review',
  hold: 'wait-for-release',
  policy: 'review-policy',
  evidence: 'inspect',
};
const retryDelays = [30_000, 60_000];
const maxFailures = 3;
const identityKeys = ['goalId', 'contractHash', 'attemptId', 'candidate', 'destination', 'landedAt'] as const;

function plain(row: DeliveryRow): DeliveryRow {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) if (value !== undefined) copy[key] = value;
  return copy as unknown as DeliveryRow;
}

function blockCode(value: unknown): BlockCode {
  return typeof value === 'string' && Object.hasOwn(blockNext, value) ? value as BlockCode : 'evidence';
}

function validate(item: DeliveryItem, prior: DeliveryRow | undefined): void {
  const text = (value: unknown) => typeof value === 'string' && value.length > 0;
  if (![item.goalId, item.contractHash, item.attemptId, item.candidate, item.destination].every(text)
    || !Number.isFinite(item.landedAt)) throw new Error('Delivery item is invalid');
  if (prior === undefined) return;
  if (typeof prior !== 'object' || prior === null || !stages.includes(prior.stage)
    || !Number.isFinite(prior.attempts) || !Number.isFinite(prior.retryAt)
    || identityKeys.some((key) => prior[key] !== item[key])) throw new Error('Delivery identity mismatch');
}

export async function reconcileDelivery(
  item: DeliveryItem,
  prior: DeliveryRow | undefined,
  io: DeliveryIo,
  now: number,
): Promise<DeliveryRow> {
  validate(item, prior);
  const startFailures = prior?.attempts ?? 0;
  let current: DeliveryRow | undefined = prior;
  let action: DeliveryAction = 'save';
  let saveFailed = false;

  if (current?.stage === 'blocked') return current;
  if (current !== undefined && current.stage !== 'published' && current.retryAt > now) return current;

  const save = async (fields: Partial<DeliveryRow> & Pick<DeliveryRow, 'stage' | 'lastAction' | 'reason' | 'next'>) => {
    const row = plain({ ...item, base: current?.base, integrated: current?.integrated, confirmed: current?.confirmed,
      attempts: 0, retryAt: 0, ...fields });
    try {
      await io.save(row);
    } catch (error) {
      saveFailed = true;
      throw error;
    }
    current = row;
    return row;
  };
  const block = (code: BlockCode, lastAction: DeliveryAction) =>
    save({ stage: 'blocked', lastAction, reason: code, next: blockNext[code] });

  try {
    if (current?.stage === 'published') {
      action = 'confirm';
      const remote = await io.remote();
      const present = current.confirmed !== undefined && remote === current.confirmed
        || current.integrated !== undefined && (remote === current.integrated || await io.contains(remote, current.integrated));
      return present ? current : await block('evidence', 'confirm');
    }

    if (current === undefined) await save({ stage: 'private', lastAction: 'save', reason: 'none', next: 'integrate' });
    if (current?.stage === 'private') {
      await save({ stage: 'awaiting-integration', lastAction: 'save', reason: 'none', next: 'integrate' });
    }

    action = 'observe';
    const observed = await io.remote();

    // A restart may find the work already landed, so check ancestry before any integrate or push.
    if (current?.integrated !== undefined) {
      action = 'confirm';
      if (observed === current.integrated || await io.contains(observed, current.integrated)) {
        return await save({ stage: 'published', lastAction: 'confirm', reason: 'none', next: 'none', confirmed: observed });
      }
    }

    let base = current?.base;
    let integrated = current?.integrated;
    if (base !== observed || integrated === undefined) {
      action = 'integrate';
      const result = await io.integrate(observed);
      if ('blocked' in result) return await block(blockCode(result.blocked), 'integrate');
      base = observed;
      integrated = result.integrated;
      await save({ stage: 'verified', lastAction: 'integrate', reason: 'none', next: 'publish', base, integrated });
    }

    action = 'observe';
    const fresh = await io.remote();
    if (fresh !== base) {
      action = 'confirm';
      if (await io.contains(fresh, integrated)) {
        return await save({ stage: 'published', lastAction: 'confirm', reason: 'none', next: 'none', confirmed: fresh });
      }
      return await save({ stage: 'awaiting-integration', lastAction: 'observe', reason: 'stale-remote', next: 'reintegrate' });
    }

    await save({ stage: 'awaiting-publication', lastAction: 'push', reason: 'none', next: 'confirm' });
    action = 'push';
    const pushed = await io.push(base, integrated);
    if (pushed && typeof pushed === 'object' && 'blocked' in pushed) return await block(blockCode(pushed.blocked), 'push');

    action = 'confirm';
    const after = await io.remote();
    if (after === integrated || await io.contains(after, integrated)) {
      return await save({ stage: 'published', lastAction: 'confirm', reason: 'none', next: 'none', confirmed: after });
    }
    throw new Error('unconfirmed');
  } catch (error) {
    if (saveFailed) throw error;
    if (prior?.stage === 'published') return current!;
    const failures = startFailures + 1;
    const stage = current?.stage ?? 'private';
    if (failures >= maxFailures) {
      return save({ stage: 'blocked', lastAction: action, reason: 'exhausted', next: 'inspect', attempts: failures });
    }
    return save({ stage, lastAction: action, reason: 'transient-failure', next: 'retry', attempts: failures,
      retryAt: now + retryDelays[failures - 1]! });
  }
}

const safeText = (value: unknown): value is Buffer => {
  if (!Buffer.isBuffer(value) || value.length === 0 || value.length > 65536 || value.includes(0)) return false;
  try {
    return !/^(?:<{7,}|>{7,}|\|{7,}|={7,})/m.test(new TextDecoder('utf-8', { fatal: true }).decode(value));
  } catch {
    return false;
  }
};

export function mergeDeliveryEdit(
  original: Buffer,
  reviewed: Buffer,
  current: Buffer,
  merge: () => Buffer | undefined,
): Buffer | undefined {
  const inputs = [original, reviewed, current];
  if (!inputs.every(safeText)) return undefined;
  if (original.equals(reviewed) || original.equals(current) || reviewed.equals(current)) return undefined;
  const merged: unknown = merge();
  if (!safeText(merged) || inputs.some((input) => input.equals(merged))) return undefined;
  return merged;
}

export interface DivergentDeliveryIo {
  verify(): Promise<unknown> | unknown;
  current(): Promise<unknown> | unknown;
  review(binding: string): Promise<unknown> | unknown;
}

export async function verifyDivergentDelivery(
  binding: string,
  io: DivergentDeliveryIo,
): Promise<'approved' | 'checks' | 'review' | 'stale'> {
  if (typeof binding !== 'string' || !/^[0-9a-f]{64}$/.test(binding)) return 'review';
  if (await io.verify() !== true) return 'checks';
  if (await io.current() !== true) return 'stale';
  const verdict = await io.review(binding);
  if (typeof verdict !== 'object' || verdict === null || Array.isArray(verdict)) return 'review';
  const keys = Reflect.ownKeys(verdict);
  if (keys.length !== 3 || !['binding', 'accept', 'reason'].every((key) => keys.includes(key))) return 'review';
  const receipt = verdict as Record<string, unknown>;
  if (receipt.binding !== binding || receipt.accept !== true
    || typeof receipt.reason !== 'string' || receipt.reason.trim() === '') return 'review';
  return await io.current() === true ? 'approved' : 'stale';
}
