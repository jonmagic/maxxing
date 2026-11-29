import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exitCode } from 'node:process';

const gitExecutable = '/Library/Developer/CommandLineTools/usr/bin/git';
const usage = 'Usage: maxxing-typescript --help | --version | selfcheck';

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

function selfcheck(): void {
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
  console.log('selfcheck passed');
}

async function main(args: string[]): Promise<number> {
  if (args.length === 1) {
    switch (args[0]) {
      case '--help':
        console.log(usage);
        return 0;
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
      case 'selfcheck':
        try {
          selfcheck();
          return 0;
        } catch (error) {
          console.error(`selfcheck failed: ${error instanceof Error ? error.message : String(error)}`);
          return 1;
        }
    }
  }
  console.error(usage);
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
