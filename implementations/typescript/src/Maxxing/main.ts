import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

type QueueLaunch = Readonly<{ path: string; bytes: Buffer }>;
let pendingLaunch: { token: object; entry: QueueLaunch } | undefined;

export function claimQueueLaunch(token: object): QueueLaunch {
  const pending = pendingLaunch;
  if (!import.meta.main || !pending || token !== pending.token) {
    throw new Error('Queue requires a direct main.ts launch');
  }
  pendingLaunch = undefined;
  return { path: pending.entry.path, bytes: Buffer.from(pending.entry.bytes) };
}

function checkLaunchPath(path: string, argument: string | undefined,
  physical: (path: string) => string = realpathSync.native): void {
  if (!argument || resolve(argument) !== path || physical(path) !== path) {
    throw new Error('Queue requires a direct canonical main.ts launch');
  }
}

const gitExecutable = '/Library/Developer/CommandLineTools/usr/bin/git';

function runGit(directory: string, args: string[]): Buffer {
  const result = spawnSync(gitExecutable, [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgSign=false',
    ...args,
  ], {
    cwd: directory,
    env: {
      HOME: directory,
      XDG_CONFIG_HOME: directory,
      PATH: '/Library/Developer/CommandLineTools/usr/bin',
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024,
  });

  if (result.error) {
    throw new Error(`git ${args[0]}: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    const detail = result.stderr.toString('utf8').trim();
    throw new Error(`git ${args[0]} failed (${result.signal ?? result.status})${detail ? `: ${detail}` : ''}`);
  }
  return result.stdout;
}

function checkLocalGit(): void {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'maxxing-typescript-'));
  try {
    const file = 'fixture.txt';
    const expected = Buffer.from('Maxxing TypeScript Git fixture\n', 'utf8');
    runGit(directory, ['init', '--quiet', '--template=', '--initial-branch=main']);
    writeFileSync(join(directory, file), expected, { flag: 'wx' });
    runGit(directory, ['add', '--', file]);
    runGit(directory, [
      '-c', 'user.name=Maxxing Fixture',
      '-c', 'user.email=fixture@example.invalid',
      'commit', '--quiet', '--no-gpg-sign', '-m', 'Add fixture',
    ]);
    const committed = runGit(directory, ['cat-file', 'blob', `HEAD:${file}`]);
    if (!committed.equals(expected)) {
      throw new Error('Committed fixture bytes differ from the expected bytes');
    }
  } finally {
    rmSync(directory, { recursive: true });
  }
  console.log('PASS TypeScriptGitFixture');
}

async function main(args: string[]): Promise<number> {
  if (args.length === 1) {
    switch (args[0]) {
      case '--fixture-native-queue': {
        const identity = (path: string) => path;
        checkLaunchPath('/verified/main.ts', '/verified/main.ts', identity);
        assert.throws(() => checkLaunchPath('/verified/main.ts', '/alternate/main.ts', identity), /direct canonical/);
        assert.throws(() => checkLaunchPath('/verified/main.ts', '/verified/main.ts', () => '/alternate/main.ts'), /direct canonical/);
        const { validateQueueFixture } = await import('./native_queue.ts');
        await validateQueueFixture();
        console.log('PASS TypeScriptNativeQueue');
        return 0;
      }
      case '--version':
        console.log('maxxing-typescript 0.1.0');
        return 0;
      case '--fixture-native-gate':
        try {
          const { validateGateFixture } = await import('./native_gate.ts');
          await validateGateFixture();
          console.log('PASS TypeScriptNativeGate');
          return 0;
        } catch (error) {
          console.error(`native gate fixture failed: ${error instanceof Error ? error.message : String(error)}`);
          return 1;
        }
      case '--fixture-native-command':
        try {
          const { validateCommandFixture } = await import('./native_command.ts');
          await validateCommandFixture();
          console.log('PASS TypeScriptNativeCommand');
          return 0;
        } catch (error) {
          console.error(`native command fixture failed: ${error instanceof Error ? error.message : String(error)}`);
          return 1;
        }
      case '--fixture-native-contracts':
        try {
          const { validateContractsFixture } = await import('./native_contracts.ts');
          validateContractsFixture();
          console.log('PASS TypeScriptNativeContracts');
          return 0;
        } catch (error) {
          console.error(`native contracts fixture failed: ${error instanceof Error ? error.message : String(error)}`);
          return 1;
        }
      case '--fixture-native-state':
        try {
          const { validateStateFixture } = await import('./native_state.ts');
          validateStateFixture();
          console.log('PASS TypeScriptNativeState');
          return 0;
        } catch (error) {
          console.error(`native state fixture failed: ${error instanceof Error ? error.message : String(error)}`);
          return 1;
        }
      case '--fixture-native-review':
        try {
          const { validateReviewFixture } = await import('./native_review.ts');
          validateReviewFixture();
          console.log('PASS TypeScriptNativeReview');
          return 0;
        } catch (error) {
          console.error(`native review fixture failed: ${error instanceof Error ? error.message : String(error)}`);
          return 1;
        }
      case '--fixture-native-inference':
        try {
          const { validateInferenceFixture } = await import('./native_inference.ts');
          validateInferenceFixture();
          console.log('PASS TypeScriptNativeInference');
          return 0;
        } catch {
          console.error('native inference fixture failed');
          return 1;
        }
      case '--fixture-native-git':
        try {
          const { validateGitFixture } = await import('./native_git.ts');
          await validateGitFixture();
          console.log('PASS TypeScriptNativeGit');
          return 0;
        } catch (error) {
          console.error(`native Git fixture failed: ${error instanceof Error ? error.message : String(error)}`);
          return 1;
        }
      case '--fixture-trusted-health':
        try {
          checkLocalGit();
          return 0;
        } catch (error) {
          console.error(`Git fixture failed: ${error instanceof Error ? error.message : String(error)}`);
          return 1;
        }
      case 'selfcheck':
        try {
          checkLocalGit();
          const { validateWorkspaceBuilderFixture } = await import('./native_workspace_builder_check.ts');
          await validateWorkspaceBuilderFixture();
          console.log('PASS TypeScriptWorkspaceBuilderIsolation');
          const { validateRollbackFixture } = await import('./native_rollback_check.ts');
          await validateRollbackFixture();
          console.log('PASS TypeScriptRollbackAndReplay');
          const { validateWatchdogFixture } = await import('./native_watchdog_check.ts');
          await validateWatchdogFixture();
          console.log('PASS TypeScriptWatchdogCleanupAndStalls');
          const { validateResilienceFixture } = await import('./native_resilience_check.ts');
          await validateResilienceFixture();
          console.log('PASS TypeScriptResilienceState');
          const { validateRepairFixture } = await import('./native_repair_check.ts');
          await validateRepairFixture();
          console.log('PASS TypeScriptRepairStallAndOscillation');
          const { validateExchangeFixture } = await import('./native_exchange_check.ts');
          await validateExchangeFixture();
          console.log('PASS TypeScriptSafeSyncAndIssueIntake');
          await (await import('./cli.ts')).checkOperatorFixtures();
          const { verifyQueue } = await import('./queue_fixture.ts');
          await verifyQueue();
          console.log('selfcheck passed');
          return 0;
        } catch (error) {
          console.error(`selfcheck failed: ${error instanceof Error ? error.message : String(error)}`);
          return 1;
        }
    }
  }
  const [command, store, state, manifest] = args;
  if (command === 'run-queue') {
    if (args.length !== 4 || store === undefined || state === undefined || manifest === undefined) {
      console.error('Usage: maxxing-typescript run-queue BARE_REPO STATE MANIFEST');
      return 2;
    }
    const path = fileURLToPath(import.meta.url);
    checkLaunchPath(path, process.argv[1]);
    const token = Object.freeze({});
    pendingLaunch = { token, entry: { path, bytes: readFileSync(path) } };
    const { runQueue } = await import('./native_queue.ts');
    await runQueue(store, state, manifest, token);
    return 0;
  }
  if (command === 'run') {
    const watch = args.length === 5 && args[4] === '--watch';
    if ((!watch && args.length !== 4) || store === undefined || state === undefined || manifest === undefined) {
      console.error('Usage: maxxing-typescript run BARE_REPO STATE MANIFEST [--watch]');
      return 2;
    }
    const path = fileURLToPath(import.meta.url);
    checkLaunchPath(path, process.argv[1]);
    // Each goal the loop runs claims its own single-use launch token, issued only after this direct launch was checked.
    const launch = () => {
      const token = Object.freeze({});
      pendingLaunch = { token, entry: { path, bytes: readFileSync(path) } };
      return token;
    };
    const { runRepositoryLoop, watchRepository } = await import('./native_loop.ts');
    const run = (signal?: AbortSignal) => runRepositoryLoop(store, state, manifest, launch, signal);
    return watch ? watchRepository(run, state) : run();
  }
  const { dispatch } = await import('./cli.ts');
  if (!args.includes('--json') || args.includes('--follow')) return dispatch(args);
  const { singleRootJson } = await import('./native_command.ts');
  const original = process.stdout.write;
  const chunks: string[] = [];
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    const callback = rest.find(item => typeof item === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  }) as typeof process.stdout.write;
  let code: number;
  try {
    code = await dispatch(args);
  } finally {
    process.stdout.write = original;
  }
  const output = chunks.join('');
  if (code !== 0 && output.trim() === '') return code;
  singleRootJson(output);
  process.stdout.write(output);
  return code;
}

if (import.meta.main) {
  // A queue promise without active handles must still exit with failure.
  process.exitCode = 1;
  void main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  }, (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`maxxing-typescript: ${JSON.stringify(message).replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}`);
    process.exitCode = 1;
  });
}
