import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { join, resolve } from 'node:path';
import { openConnectivity, type Connectivity } from './native_connectivity.ts';
import { openEngineEvents, type EngineEvents } from './native_events.ts';
import { openFailureHistory } from './native_failures.ts';

export type QueueState = {
  reserve(limit: number, blocked?: (at: number) => void): boolean;
  newAttempt(): { id: string; write(name: string, bytes: Buffer): void };
  repair: RepairState;
  events: EngineEvents;
  connectivity: Connectivity;
  history: ReturnType<typeof openFailureHistory>;
};
export type RepairState = { read(): Buffer | undefined; write(bytes: Buffer): void };

const bound = 1024 * 1024;
const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const ticksPerMs = 10_000n;
const windowTicks = 86400n * 10_000_000n;
const statOptions = { bigint: true } as const;

function timestamp(line: string): bigint {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?(?:Z|\+00:00)$/.exec(line);
  if (!match || match[0] !== line) throw new Error('Malformed reservation timestamp');
  const [, y, m, d, h, min, s, fraction = ''] = match;
  const date = new Date(0);
  date.setUTCFullYear(+y, +m - 1, +d);
  date.setUTCHours(+h, +min, +s, 0);
  if (date.getUTCFullYear() !== +y || date.getUTCMonth() !== +m - 1 || date.getUTCDate() !== +d ||
      date.getUTCHours() !== +h || date.getUTCMinutes() !== +min || date.getUTCSeconds() !== +s) {
    throw new Error('Invalid reservation calendar timestamp');
  }
  return BigInt(date.getTime()) * ticksPerMs + BigInt(fraction.padEnd(7, '0'));
}

function reservation(bytes: Buffer, limit: number, now: number, blocked?: (at: number) => void): Buffer | undefined {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid reservation limit');
  if (bytes.length > bound) throw new Error('Reservation ledger exceeds 1 MiB');
  const text = bytes.toString('utf8');
  if (text && !text.endsWith('\n')) throw new Error('Incomplete reservation ledger line');
  const cutoff = BigInt(now) * ticksPerMs - windowTicks;
  const retained = text ? text.slice(0, -1).split('\n').filter(line => timestamp(line) > cutoff) : [];
  if (retained.length >= limit) {
    if (limit && blocked) {
      // A lowered limit can require several expirations. Round fractional
      // milliseconds up so the next pass actually has a free slot.
      const times = retained.map(timestamp).sort((a, b) => Number(a - b));
      blocked(Number((times[times.length - limit] + windowTicks + ticksPerMs - 1n) / ticksPerMs));
    }
    return undefined;
  }
  retained.push(new Date(now).toISOString());
  const next = Buffer.from(`${retained.join('\n')}\n`);
  if (next.length > bound) throw new Error('Reservation ledger exceeds 1 MiB');
  return next;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function same(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

const aclRights = new Set([
  'read', 'write', 'execute', 'delete', 'append', 'readattr', 'writeattr', 'readextattr', 'writeextattr',
  'readsecurity', 'writesecurity', 'chown', 'list', 'search', 'add_file', 'add_subdirectory', 'delete_child', 'synchronize',
]);

function privateAcl(output: string, path: string, directory: boolean): boolean {
  if (!output.endsWith('\n') || /[^\x20-\x7e\n]/.test(output)) return false;
  const [header, ...rows] = output.slice(0, -1).split('\n');
  const entry = /^([d-]rwx------|-rw-------)([+@]?) +[1-9]\d* +[^ ]+ +[^ ]+ +\d+ +maxxing-state (.+)$/.exec(header);
  const escapedPath = Buffer.from(path).reduce((text, byte) => {
    if (byte === 92) return text + '\\\\';
    if (byte >= 32 && byte <= 126) return text + String.fromCharCode(byte);
    return text + '\\' + byte.toString(8).padStart(3, '0');
  }, '');
  if (!entry || entry[1] !== (directory ? 'drwx------' : '-rw-------') || entry[3] !== escapedPath ||
      (entry[2] === '+' && !rows.length) || (!entry[2] && rows.length)) return false;
  return rows.every((row, index) => {
    const ace = /^ *(0|[1-9]\d*): (?:user:[^: ](?:[^:]*[^: ])?|group:[^: ](?:[^:]*[^: ])?|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})(?: inherited)? deny ([a-z_]+(?:,[a-z_]+)*)$/.exec(row);
    if (!ace || ace[1] !== String(index)) return false;
    const tokens = ace[2].split(',');
    const inheritance = ['file_inherit', 'directory_inherit', 'limit_inherit', 'only_inherit'];
    return new Set(tokens).size === tokens.length && tokens.some(token => aclRights.has(token)) &&
      tokens.every(token => aclRights.has(token) || (directory && inheritance.includes(token)));
  });
}

function checkIdentity(path: string, fd: number, directory: boolean): BigIntStats {
  const entry = lstatSync(path, statOptions);
  const opened = fstatSync(fd, statOptions);
  if (realpathSync.native(path) !== path || !same(entry, opened) || opened.uid !== BigInt(process.geteuid!()) ||
      (opened.mode & 0o7777n) !== (directory ? 0o700n : 0o600n) ||
      (directory ? !opened.isDirectory() : !opened.isFile() || opened.nlink !== 1n)) {
    throw new Error(`Unsafe queue state entry: ${path}`);
  }
  return opened;
}

function check(path: string, fd: number, directory = false): void {
  const opened = checkIdentity(path, fd, directory);
  // Node's stat API does not expose Darwin extended ACLs.
  const env = { LC_ALL: 'C' };
  Object.defineProperty(env, 'NODE_V8_COVERAGE', { value: undefined });
  const acl = spawnSync('/bin/ls', ['-ledB', '-D', 'maxxing-state', '--', path], {
    env, shell: false, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 65536,
  });
  if (acl.error) throw acl.error;
  if (acl.status !== 0 || acl.stderr !== '' || !privateAcl(acl.stdout, path, directory) ||
      !same(opened, checkIdentity(path, fd, directory))) {
    throw new Error(`Could not verify private queue state entry: ${path}`);
  }
}

function openChecked(path: string, access: number, directory = false): number {
  const fd = openSync(path, flags | access, directory ? 0o700 : 0o600);
  try {
    check(path, fd, directory);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function makeDirectory(path: string): void {
  try { mkdirSync(path, 0o700); } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
  }
}

function readLedger(path: string): { bytes: Buffer; identity?: BigIntStats } {
  let fd: number;
  try { fd = openChecked(path, constants.O_RDONLY); } catch (error) {
    if (hasCode(error, 'ENOENT')) return { bytes: Buffer.alloc(0) };
    throw error;
  }
  try {
    const bytes = Buffer.alloc(bound + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    check(path, fd);
    return { bytes: bytes.subarray(0, used), identity: fstatSync(fd, statOptions) };
  } finally { closeSync(fd); }
}

export async function withQueueState<T>(directory: string, action: (state: QueueState) => Promise<T>): Promise<T> {
  if (process.platform !== 'darwin') throw new Error('Native queue state requires macOS');
  if (!directory || directory.split('/').includes('..')) throw new Error('Invalid queue directory');
  const root = resolve(directory);
  const parent = resolve(root, '..');
  if (realpathSync.native(parent) !== parent) throw new Error('Queue parent is a symlink alias');
  makeDirectory(root);
  const rootFd = openChecked(root, constants.O_RDONLY | constants.O_DIRECTORY, true);
  try {
    const lockPath = join(root, 'queue.lock');
    const lockFd = openChecked(lockPath, constants.O_RDWR | constants.O_CREAT);
    try {
      const lock = spawnSync('/usr/bin/lockf', ['-s', '-t', '0', '3'], {
        stdio: ['ignore', 'ignore', 'pipe', lockFd], env: { LC_ALL: 'C' }, timeout: 5000,
      });
      if (lock.error) throw lock.error;
      if (lock.status !== 0) throw new Error(`Queue lock failed (${lock.signal ?? lock.status})`);
      const evidence = join(root, 'evidence');
      check(root, rootFd, true);
      check(lockPath, lockFd);
      makeDirectory(evidence);
      const evidenceFd = openChecked(evidence, constants.O_RDONLY | constants.O_DIRECTORY, true);
      let active = true;
      const attempts: { path: string; fd: number }[] = [];
      function verify(): void {
        if (!active) throw new Error('Queue state callback has ended');
        check(root, rootFd, true);
        check(lockPath, lockFd);
        check(evidence, evidenceFd, true);
      }
      function persist(path: string, bytes: Buffer, identity: BigIntStats | undefined) {
        const temp = join(root, `.state-${randomBytes(16).toString('hex')}`);
        const fd = openChecked(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
        let renamed = false;
        try {
          writeFileSync(fd, bytes);
          fsyncSync(fd);
          verify();
          check(temp, fd);
          const current = lstatSync(path, { ...statOptions, throwIfNoEntry: false });
          if (identity ? !current || !same(identity, current) || current.nlink !== 1n : current) {
            throw new Error('Queue state changed before commit');
          }
          renameSync(temp, path);
          renamed = true;
          check(path, fd);
          fsyncSync(rootFd);
          verify();
        } finally {
          try {
            if (!renamed && same(lstatSync(temp, statOptions), fstatSync(fd, statOptions))) unlinkSync(temp);
          } finally { closeSync(fd); }
        }
      }
      try {
        fsyncSync(rootFd);
        const repair = join(root, 'repairs.json');
        const events = openEngineEvents(root);
        events.clearStale();
        const result = await action({
          events,
          connectivity: openConnectivity(root, events),
          history: openFailureHistory(root, events),
          repair: {
            read() {
              verify();
              const { bytes, identity } = readLedger(repair);
              verify();
              return identity ? bytes : undefined;
            },
            write(bytes) {
              verify();
              if (!Buffer.isBuffer(bytes) || bytes.length > bound) throw new Error('Invalid repair ledger bytes');
              persist(repair, bytes, readLedger(repair).identity);
            },
          },
          reserve(limit, blocked) {
            verify();
            const ledger = join(root, 'openai-reservations');
            const { bytes, identity } = readLedger(ledger);
            const next = reservation(bytes, limit, Date.now(), blocked);
            if (!next) return false;
            persist(ledger, next, identity);
            return true;
          },
          newAttempt() {
            verify();
            const id = randomBytes(16).toString('hex');
            const path = join(evidence, id);
            mkdirSync(path, 0o700);
            const fd = openChecked(path, constants.O_RDONLY | constants.O_DIRECTORY, true);
            attempts.push({ path, fd });
            fsyncSync(evidenceFd);
            verify();
            return {
              id,
              write(name, bytes) {
                verify();
                if (typeof name !== 'string' || name.length > 255 || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(name) ||
                    !Buffer.isBuffer(bytes) || bytes.length > bound) throw new Error('Invalid attempt evidence');
                check(path, fd, true);
                const target = join(path, name);
                const file = openChecked(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
                try {
                  writeFileSync(file, bytes);
                  fsyncSync(file);
                  check(target, file);
                  fsyncSync(fd);
                  check(path, fd, true);
                  verify();
                } finally { closeSync(file); }
              },
            };
          },
        });
        verify();
        for (const { path, fd } of attempts) check(path, fd, true);
        return result;
      } finally {
        active = false;
        try {
          for (const { fd } of attempts) closeSync(fd);
        } finally { closeSync(evidenceFd); }
      }
    } finally { closeSync(lockFd); }
  } finally { closeSync(rootFd); }
}

export function validateStateFixture(): void {
  const now = Date.UTC(2024, 2, 1);
  const exact = '2024-02-29T00:00:00+00:00';
  const inside = '2024-02-29T00:00:00.0000001Z';
  assert.equal(timestamp(inside) - timestamp(exact), 1n);
  for (const invalid of ['2023-02-29T00:00:00Z', '1900-02-29T00:00:00Z', '2024-04-31T00:00:00Z',
    '2024-01-01T24:00:00Z', '2024-01-01T00:00:60Z', '2024-01-01T00:00:00.12345678Z',
    '2024-01-01T00:00:00-00:00', '2024-01-01T00:00:00Z\r']) {
    assert.throws(() => timestamp(invalid));
  }
  assert.equal(timestamp('2000-02-29T00:00:00.1Z'), timestamp('2000-02-29T00:00:00.1000000+00:00'));
  assert.equal(reservation(Buffer.alloc(0), 0, now), undefined);
  let wakeAt: number | undefined;
  const full = Buffer.from('2024-02-29T00:00:03Z\n' + inside + '\n');
  assert.equal(reservation(full, 2, now, at => wakeAt = at), undefined);
  assert.equal(wakeAt, now + 1);
  assert.equal(reservation(full, 1, now, at => wakeAt = at), undefined);
  assert.equal(wakeAt, now + 3000);
  assert.equal(reservation(Buffer.from(`${exact}\n${inside}\n`), 1, now), undefined);
  assert.equal(reservation(Buffer.from(`${exact}\n${inside}\n`), 2, now)?.toString(),
    `${inside}\n2024-03-01T00:00:00.000Z\n`);
  assert.throws(() => reservation(Buffer.from(inside), 1, now), /Incomplete/);
  assert.throws(() => reservation(Buffer.alloc(bound + 1), 1, now), /1 MiB/);

  const path = '/fixture/queue.lock';
  const listing = (marker: string) => `-rw-------${marker} 1 fixture staff 0 maxxing-state ${path}\n`;
  const deny = ' 0: group:everyone deny delete\n';
  assert.ok(privateAcl(listing(' '), path, false));
  assert.ok(privateAcl(listing('@'), path, false));
  assert.ok(privateAcl(listing('+') + deny, path, false));
  assert.ok(privateAcl(listing('@') + deny + ' 1: user:fixture inherited deny write,append\n', path, false));
  for (const invalid of ['', deny, listing('+'), listing(' ') + deny, listing('+') + deny.trimEnd(),
    listing('+') + ' 0: group:everyone allow delete\n',
    listing('+') + deny + ' 1: user:fixture allow readsecurity\n',
    listing('+') + ' 0: group:everyone deny delete,unknown\n',
    listing('+') + ' 1: group:everyone deny delete\n',
    listing('+') + deny + 'unframed output\n', listing(' ') + listing(' '),
    listing(' ').replace('maxxing-state', '99:99'),
    listing(' ').replace('maxxing-state', 'Feb 29 99:99'),
    listing(' ').replace('maxxing-state', 'other-marker'),
    listing(' ').replace('rw-------', 'rw-r-----'), listing(' ').replace(path, '/other')]) {
    assert.equal(privateAcl(invalid, path, false), false);
  }
}
