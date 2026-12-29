import assert from 'node:assert/strict';
import { reconcileDelivery, type DeliveryIo, type DeliveryItem, type DeliveryRow } from './native_delivery.ts';

const item: DeliveryItem = {
  goalId: 'goal', contractHash: 'sha256:c', attemptId: 'attempt', candidate: 'cand', destination: 'main', landedAt: 1000,
};

interface Fake {
  io: DeliveryIo;
  saves: DeliveryRow[];
  pushes: string[];
  calls: string[];
  state: { remote: string; landed: Set<string>; failures: Set<string>; pushLands: boolean; blocked?: string; saveFailAt?: number };
  script: string[];
}

function fake(remote = 'b1'): Fake {
  const saves: DeliveryRow[] = [];
  const pushes: string[] = [];
  const calls: string[] = [];
  const script: string[] = [];
  const state: Fake['state'] = { remote, landed: new Set(), failures: new Set(), pushLands: true };
  let integrations = 0;
  const maybeFail = (name: string) => {
    calls.push(name);
    if (state.failures.has(name)) throw new Error('secret detail');
  };
  const io: DeliveryIo = {
    async save(row) {
      if (state.saveFailAt === saves.length + 1) throw new Error('disk');
      saves.push(row);
    },
    async remote() {
      maybeFail('remote');
      const scripted = script.shift();
      if (scripted !== undefined) state.remote = scripted;
      return state.remote;
    },
    async contains(remoteSha, integrated) {
      return remoteSha === integrated || state.landed.has(integrated) && remoteSha.startsWith('landed');
    },
    async integrate(base) {
      maybeFail('integrate');
      if (state.blocked) return { blocked: state.blocked };
      return { integrated: `i${++integrations}-${base}` };
    },
    async push(base, integrated) {
      maybeFail('push');
      pushes.push(`${base}>${integrated}`);
      if (state.pushLands) {
        state.remote = `landed-${integrated}`;
        state.landed.add(integrated);
      }
    },
  };
  return { io, saves, pushes, calls, state, script };
}

const last = (f: Fake) => f.saves[f.saves.length - 1]!;

export async function validateDeliveryFixture(): Promise<void> {
  // Successful stages in order.
  let f = fake();
  let row = await reconcileDelivery(item, undefined, f.io, 0);
  assert.deepEqual(f.saves.map((r) => r.stage), ['private', 'awaiting-integration', 'verified', 'awaiting-publication', 'published']);
  assert.equal(row, last(f));
  assert.equal(row.confirmed, `landed-${row.integrated}`);
  assert.equal(row.reason, 'none');
  assert.equal(f.pushes.length, 1);

  // Published replay rechecks the remote without writes or pushes; loss blocks.
  const count = f.saves.length;
  assert.equal(await reconcileDelivery(item, row, f.io, 10), row);
  assert.equal(f.saves.length, count);
  assert.equal(f.pushes.length, 1);
  f.state.remote = 'elsewhere';
  f.state.landed.clear();
  row = await reconcileDelivery(item, row, f.io, 20);
  assert.equal([row.stage, row.reason, row.integrated !== undefined].join(), 'blocked,evidence,true');
  assert.equal(f.pushes.length, 1);

  // Stale remote before push defers and never pushes; the streak resets.
  f = fake();
  f.script.push('b1', 'b2');
  row = await reconcileDelivery(item, undefined, f.io, 0);
  assert.equal([row.stage, row.reason, row.attempts].join(), 'awaiting-integration,stale-remote,0');
  assert.equal(f.pushes.length, 0);
  row = await reconcileDelivery(item, row, f.io, 1);
  assert.equal(row.stage, 'published');
  assert.deepEqual(f.pushes, ['b2>i2-b2']);

  f = fake();
  f.state.failures.add('integrate');
  row = await reconcileDelivery(item, undefined, f.io, 0);
  assert.equal(row.attempts, 1);
  f.state.failures.clear();
  f.script.push('b1', 'b2');
  row = await reconcileDelivery(item, row, f.io, 30_000);
  assert.equal([row.reason, row.attempts].join(), 'stale-remote,0');

  // Interrupted publication: push lands but throws; restart records it without pushing again.
  f = fake();
  f.io.push = async (base, integrated) => {
    f.pushes.push(`${base}>${integrated}`);
    f.state.remote = `landed-${integrated}`;
    f.state.landed.add(integrated);
    throw new Error('connection reset');
  };
  row = await reconcileDelivery(item, undefined, f.io, 0);
  assert.equal([row.stage, row.lastAction, row.reason, row.retryAt].join(), 'awaiting-publication,push,transient-failure,30000');
  assert.ok(row.integrated);
  const before = f.calls.length;
  assert.equal(await reconcileDelivery(item, row, f.io, 29_999), row);
  assert.equal(f.calls.length, before);
  row = await reconcileDelivery(item, row, f.io, 30_000);
  assert.equal(row.stage, 'published');
  assert.equal(f.pushes.length, 1);

  // Crash after push, before the success record, then restart.
  f = fake();
  f.state.saveFailAt = 5;
  await assert.rejects(reconcileDelivery(item, undefined, f.io, 0), /disk/);
  assert.equal(last(f).stage, 'awaiting-publication');
  assert.equal(f.pushes.length, 1);
  f.state.saveFailAt = undefined;
  row = await reconcileDelivery(item, last(f), f.io, 1);
  assert.equal(row.stage, 'published');
  assert.equal(f.pushes.length, 1);

  // Blocked approval and checks never push and stay blocked.
  for (const code of ['approval', 'checks']) {
    f = fake();
    f.state.blocked = code;
    row = await reconcileDelivery(item, undefined, f.io, 0);
    assert.equal([row.stage, row.reason].join(), `blocked,${code}`);
    assert.ok(row.next.length > 0);
    assert.equal(f.pushes.length, 0);
    const calls = f.calls.length;
    assert.equal(await reconcileDelivery(item, row, f.io, 1e9), row);
    assert.equal(f.calls.length, calls);
  }

  // Unconfirmed success: three consecutive failed visits exhaust, preserving the SHA.
  f = fake();
  f.state.pushLands = false;
  row = await reconcileDelivery(item, undefined, f.io, 0);
  const integrated = row.integrated;
  assert.equal([row.stage, row.reason, row.lastAction, row.attempts, row.retryAt].join(), 'awaiting-publication,transient-failure,confirm,1,30000');
  row = await reconcileDelivery(item, row, f.io, 30_000);
  assert.equal([row.attempts, row.retryAt, row.lastAction].join(), '2,90000,confirm');
  row = await reconcileDelivery(item, row, f.io, 90_000);
  assert.equal([row.stage, row.reason, row.integrated].join(), `blocked,exhausted,${integrated}`);

  // Transient recovery.
  f = fake();
  f.state.failures.add('remote');
  row = await reconcileDelivery(item, undefined, f.io, 0);
  assert.equal([row.stage, row.attempts, row.retryAt, row.lastAction].join(), 'awaiting-integration,1,30000,observe');
  f.state.failures.clear();
  row = await reconcileDelivery(item, row, f.io, 30_000);
  assert.equal([row.stage, row.attempts].join(), 'published,0');

  // Exhaustion on repeated read failures, without storing thrown messages.
  f = fake();
  f.state.failures.add('remote');
  row = await reconcileDelivery(item, undefined, f.io, 0);
  row = await reconcileDelivery(item, row, f.io, 30_000);
  assert.equal(row.retryAt, 90_000);
  row = await reconcileDelivery(item, row, f.io, 90_000);
  assert.equal([row.stage, row.reason].join(), 'blocked,exhausted');
  assert.ok(!JSON.stringify(f.saves).includes('secret'));

  // Identity mismatch fails closed.
  await assert.rejects(reconcileDelivery({ ...item, attemptId: 'other' }, row, f.io, 0), /identity/);
}
