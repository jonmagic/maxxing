import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from './native_command.ts';

export async function validateWatchdogFixture(): Promise<void> {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'maxxing-watchdog-'));
  const options = { cwd, env: { PATH: '/usr/bin:/bin' }, timeoutMs: 2000, maxOutputBytes: 4096 };
  const lock = join(cwd, 'grandchild.lock');
  try {
    const result = await runCommand(['/bin/bash', '-c', '/bin/bash -c "$1" fixture "$2" "$3" & wait',
      'fixture', '/usr/bin/lockf -k "$1" /bin/bash -c "$2" & wait', lock,
      'printf "grandchild acquired lock\\n"; exec /bin/sleep 30'], options);
    assert.equal(result.termination, 'timeout');
    assert.equal(result.stdout.toString(), 'grandchild acquired lock\n');
    const released = await runCommand(['/usr/bin/lockf', '-k', '-t', '0', lock, '/usr/bin/true'], options);
    assert.equal(released.termination, 'exit');
    assert.equal(released.code, 0, 'Timed-out grandchild still holds the lock');
  } finally {
    rmSync(cwd, { recursive: true });
  }
}
