import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runCommand, workspaceProgress } from './native_command.ts';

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

    const ownerLock = join(cwd, 'owner.lock');
    const owner = spawn(process.execPath, ['--no-warnings', '--no-addons', '--input-type=module', '--eval', `
      import { runCommand } from ${JSON.stringify(new URL('./native_command.ts', import.meta.url).href)};
      await runCommand(['/usr/bin/lockf', '-k', process.argv[1], '/bin/sleep', '30'], {
        cwd: process.argv[2], env: { PATH: '/usr/bin:/bin' }, timeoutMs: 12000, maxOutputBytes: 4096,
      });
    `, ownerLock, cwd], { stdio: 'ignore', env: options.env });
    const ownerExit = once(owner, 'exit');
    async function lockStatus() {
      return (await runCommand(['/usr/bin/lockf', '-k', '-t', '0', ownerLock, '/usr/bin/true'], options)).code;
    }
    try {
      const deadline = Date.now() + 5000;
      while ((!existsSync(ownerLock) || await lockStatus() !== 75) && Date.now() < deadline) await sleep(25);
      assert.equal(await lockStatus(), 75, 'Owner fixture command never acquired its lock');
      owner.kill('SIGKILL');
      assert.deepEqual(await ownerExit, [null, 'SIGKILL']);
      const releasedBy = Date.now() + 5000;
      while (await lockStatus() === 75 && Date.now() < releasedBy) await sleep(25);
      assert.equal(await lockStatus(), 0, 'Owner-death cleanup did not release the lock before the backstop');
    } finally {
      owner.kill('SIGKILL');
      await ownerExit;
    }

    const hung = await runCommand(['/bin/sleep', '30'], { ...options, timeoutMs: 5000, silenceTimeoutMs: 500 });
    assert.equal(hung.termination, 'hung');
    const git = '/Library/Developer/CommandLineTools/usr/bin/git';
    const env = { ...options.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
    for (const args of [['init', '--template='], ['commit', '--allow-empty', '-m', 'baseline']]) {
      assert.equal((await runCommand([git, ...args], { ...options, env })).code, 0);
    }
    const spinning = await runCommand(['/bin/sh', '-c', 'while :; do printf "."; /bin/sleep 0.05; done'], {
      ...options, timeoutMs: 5000, progress: workspaceProgress(cwd, git, env, 400, 75),
    });
    assert.equal(spinning.termination, 'livelock');
    assert.ok(spinning.stdout.length > 0);
  } finally {
    rmSync(cwd, { recursive: true });
  }
}
