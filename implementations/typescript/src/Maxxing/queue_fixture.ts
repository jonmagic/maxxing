import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCommand } from './native_command.ts';
import { goalHash, parseQueue } from './native_contracts.ts';
import { sourceProfiles } from './native_profile.ts';

const source = fileURLToPath(new URL('.', import.meta.url));
const { root: scope } = sourceProfiles.typescript;
const cliPath = `${scope}cli.ts`;
const obsoletePath = `${scope}obsolete.ts`;
const goalId = 'typescript-fixture-hello';
const git = '/Library/Developer/CommandLineTools/usr/bin/git';
const builder = 'fixture-builder';
const reviewer = 'fixture-reviewer';
const original = 'export function dispatch(args: readonly string[]): number | Promise<number> {';
const replacement = `${original}\n  if (args.length === 1 && args[0] === 'fixture-hello') {\n    if (process.getBuiltinModule('node:fs').existsSync(new URL('./obsolete.ts', import.meta.url))) return 1;\n    console.log('hello');\n    return 0;\n  }`;

function providerEvents(model: string, content: string): string {
  const timestamp = '2026-01-01T00:00:00Z';
  const event = (type: string, data: object) => ({ type, data, id: type, timestamp, parentId: null });
  return [event('session.start', { selectedModel: model }),
    event('assistant.message', { model, content, phase: 'final_answer', toolRequests: [] }),
    { type: 'result', timestamp, sessionId: 'queue-fixture', exitCode: 0, usage: {} },
  ].map(value => JSON.stringify(value)).join('\n') + '\n';
}

function receipts(state: string): string[] {
  return readdirSync(join(state, 'evidence')).sort().map(name => {
    assert.match(name, /^[0-9a-f]{32}$/);
    return join(state, 'evidence', name);
  });
}

function passedReceipt(path: string): void {
  const { results } = JSON.parse(readFileSync(path, 'utf8'));
  assert.ok(results.length > 0);
  for (const result of results) {
    assert.equal(result.passed, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.termination, 'exit');
    assert.equal(result.signal, null);
  }
  const checks = results.filter((result: { kind: string }) => result.kind === 'check');
  assert.deepEqual(checks.map((result: { args: string[]; stdout: string }) =>
    [result.args, Buffer.from(result.stdout, 'base64').toString('utf8')]), [[['fixture-hello'], 'hello\n']]);
}

function interruptAfterQueueAction(stateSource: string): string {
  const checkpoint = 'for (const { path, fd } of attempts) check(path, fd, true);';
  const lines = readFileSync(stateSource, 'utf8').split('\n');
  const lineNumber = lines.findIndex(line => line.trim() === checkpoint);
  assert.ok(lineNumber >= 0 && lines.findLastIndex(line => line.trim() === checkpoint) === lineNumber,
    'Cannot locate the queue checkpoint before state cleanup');
  const location = { url: pathToFileURL(stateSource).href, lineNumber };
  // A fixture-only preloader attaches in-process, without an inspector port or a test switch in the queue.
  return `import { Session } from 'node:inspector/promises';
const session = new Session();
session.connect();
await session.post('Debugger.enable');
const { breakpointId } = await session.post('Debugger.setBreakpointByUrl', ${JSON.stringify(location)});
session.on('Debugger.paused', ({ params }) => {
  if (params.hitBreakpoints?.includes(breakpointId)) process.kill(process.pid, 'SIGKILL');
  void session.post('Debugger.resume');
});\n`;
}

export async function verifyQueue(): Promise<void> {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'maxxing-typescript-queue-'));
  const node = realpathSync(process.execPath);
  const home = join(directory, 'home');
  const provider = join(directory, 'providers');
  const disabled = join(directory, 'disabled');
  const seed = join(directory, 'seed');
  const seedSource = join(seed, scope);
  const entry = join(seedSource, 'main.ts');
  const manifest = join(directory, 'queue.json');
  const calls = join(home, 'calls');
  const target = join(directory, 'target.git');
  const state = join(directory, 'state');
  const env = { HOME: home, PATH: `${provider}:/usr/bin:/bin`, LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file' };
  const offline = { ...env, PATH: `${disabled}:/usr/bin:/bin` };
  const accepted = JSON.stringify({ accept: true, reason: 'The fixture gate verified hello.' });
  const shell = '#!/bin/sh\nset -eu\n';
  const denyProvider = `${shell}printf '%s\\n' unexpected >>"$HOME/calls"\nexit 97\n`;

  function setVerdict(verdict: string): void {
    writeFileSync(join(home, 'review.jsonl'), providerEvents(reviewer, verdict), { mode: 0o600 });
    writeFileSync(calls, '', { mode: 0o600 });
  }

  const execute = (argv: string[], environment = env) => runCommand(argv, {
    // A landing parses every source in its own disk image, once before review and again for health.
    cwd: directory, env: environment, timeoutMs: argv.includes('run-queue') ? 360_000 : 120_000, maxOutputBytes: 64 * 1024,
  });

  async function run(argv: string[], environment = env, code = 0): Promise<string> {
    const result = await execute(argv, environment);
    assert.equal(result.termination, 'exit', `Fixture command failed to exit: ${result.stderr.toString('utf8')}`);
    assert.equal(result.code, code, result.stderr.toString('utf8'));
    return (code === 0 ? result.stdout : result.stderr).toString('utf8').trimEnd();
  }

  const invoke = (args: string[], environment = env, code = 0) => run([node, '--no-addons', entry, ...args], environment, code);
  const at = (repo: string, ...args: string[]) => run([git, '--no-replace-objects', '-C', repo,
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'maintenance.auto=false', ...args]);
  const tip = (repo: string) => at(repo, 'rev-parse', 'refs/heads/main');
  const queue = (repo: string, storage: string, environment = env, code = 0) =>
    invoke(['run-queue', repo, storage, manifest], environment, code);

  async function seedTarget(repo: string): Promise<void> {
    await run([git, 'init', '-q', '--bare', '--template=', '--initial-branch=main', repo]);
    await at(repo, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', seed, 'refs/heads/main:refs/heads/main');
  }

  try {
    for (const path of [home, provider, disabled, seedSource]) mkdirSync(path, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(source)) {
      if (/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.ts$/.test(name)) copyFileSync(join(source, name), join(seedSource, name));
    }
    writeFileSync(join(seedSource, 'obsolete.ts'), 'export const obsolete = true;\n');
    await at(seed, 'init', '-q', '--template=', '--initial-branch=main');
    await at(seed, 'add', '--all');
    await at(seed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Seed queue fixture');
    const base = await tip(seed);
    await seedTarget(target);

    const settings = {
      openAiCallsPerDay: 0,
      openAiBuilder: { provider: 'openai', model: 'fixture-unused', effort: 'low' },
      copilotBuilder: { provider: 'copilot', model: builder, effort: 'low' },
      copilotReviewer: { provider: 'copilot', model: reviewer, effort: 'low' },
      goals: [{ id: goalId, ambitionId: 'guide-refresh', title: 'Teach the fixture to say hello',
        body: 'Add a fixture-hello command that prints hello and delete obsolete.ts.', language: 'typescript',
        editableFiles: [cliPath, obsoletePath], contextFiles: [], checks: [{ args: ['fixture-hello'], expectedOutput: 'hello' }] }],
    };
    const manifestBytes = Buffer.from(JSON.stringify(settings));
    writeFileSync(manifest, manifestBytes, { mode: 0o600 });
    const hash = goalHash(parseQueue(manifestBytes).goals[0]);
    const proposal = JSON.stringify({ edits: [
      { path: cliPath, old: original, new: replacement }, { path: obsoletePath, delete: true },
    ] });
    writeFileSync(join(home, 'build.jsonl'), providerEvents(builder, proposal), { mode: 0o600 });
    writeFileSync(join(provider, 'copilot'), `${shell}exec /usr/bin/sandbox-exec -p '(version 1) (allow default) (deny network*)' /bin/sh "$HOME/provider.sh" "$@"\n`, { mode: 0o700 });
    writeFileSync(join(home, 'provider.sh'), `${shell}/bin/cat >/dev/null
test "$1" = --model
case "$2" in
  ${builder}) answer=build ;;
  ${reviewer}) answer=review ;;
  *) exit 98 ;;
esac
printf '%s\\n' "$2" >>"$HOME/calls"
exec /bin/cat "$HOME/$answer.jsonl"
`, { mode: 0o600 });
    for (const path of [join(provider, 'codex'), join(disabled, 'codex'), join(disabled, 'copilot')]) {
      writeFileSync(path, denyProvider, { mode: 0o700 });
    }
    const providerCalls = `${builder}\n${reviewer}\n`;

    assert.match(await invoke(['fixture-hello'], offline, 2), /^Usage: /);
    assert.equal(await invoke(['status', target], offline), `main ${base}`);
    setVerdict(accepted);
    await queue(target, state);
    const landed = await tip(target);
    assert.equal(await at(target, 'rev-parse', `${landed}^1`), base);
    assert.equal(await at(target, 'diff', '--name-only', base, landed), `${cliPath}\n${obsoletePath}`);
    assert.equal(await at(target, 'ls-tree', '--name-only', landed, '--', obsoletePath), '');
    const originalCLI = readFileSync(join(seedSource, 'cli.ts'), 'utf8');
    assert.equal(await at(target, 'show', `${landed}:${cliPath}`), originalCLI.replace(original, replacement).trimEnd());
    assert.equal(await at(target, 'show', '-s', '--format=%(trailers:key=Goal-Id,valueonly)', landed), goalId);
    assert.equal(await at(target, 'show', '-s', '--format=%(trailers:key=Contract-Hash,valueonly)', landed), hash);
    const attempt = await at(target, 'show', '-s', '--format=%(trailers:key=Attempt-Id,valueonly)', landed);
    assert.match(attempt, /^[0-9a-f]{32}$/);
    const evidence = join(state, 'evidence', attempt);
    assert.deepEqual(receipts(state), [evidence]);
    assert.match(readFileSync(join(evidence, 'candidate.diff'), 'utf8'), /deleted file mode 100644/);
    passedReceipt(join(evidence, 'gate.json'));
    passedReceipt(join(evidence, 'health.json'));
    assert.equal(readFileSync(join(evidence, 'review.json'), 'utf8'), accepted);
    assert.equal(existsSync(join(state, 'active-attempt.json')), false);
    const events = readFileSync(join(state, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const landedEvent = events.find(event => event.kind === 'goal.landed');
    assert.deepEqual([landedEvent.goalId, landedEvent.contractHash, landedEvent.attemptId,
      landedEvent.firstTry, landedEvent.commit], [goalId, hash, attempt, true, landed]);
    assert.deepEqual(events.filter(event => event.kind === 'attempt.phase').map(event => event.summary),
      ['building', 'checking', 'reviewing', 'health-checking', 'landing'].map(phase => `Attempt phase: ${phase}`));
    assert.equal(readFileSync(calls, 'utf8'), providerCalls);
    assert.equal(await invoke(['status', target], offline), `main ${landed}`);
    console.log('PASS TypeScriptQueueLanding');

    renameSync(state, join(directory, 'saved-state'));
    assert.ok(!existsSync(state));
    await queue(target, state, offline);
    const replays = receipts(state);
    assert.equal(replays.length, 1);
    const [replayed] = replays;
    assert.deepEqual(readdirSync(replayed), ['replay.json']);
    passedReceipt(join(replayed, 'replay.json'));
    assert.equal(await tip(target), landed);
    assert.equal(readFileSync(calls, 'utf8'), providerCalls);
    console.log('PASS TypeScriptQueueReplayAfterStateLoss');

    const crashTarget = join(directory, 'interrupted.git');
    const crashState = join(directory, 'interrupted-state');
    const preloader = join(directory, 'interrupt.mjs');
    writeFileSync(preloader, interruptAfterQueueAction(join(seedSource, 'native_state.ts')), { mode: 0o600 });
    await seedTarget(crashTarget);
    setVerdict(accepted);
    const crash = await execute([node, '--no-addons', '--import', preloader, entry, 'run-queue', crashTarget, crashState, manifest]);
    assert.equal(crash.termination, 'signal', crash.stderr.toString('utf8'));
    assert.equal(crash.signal, 'SIGKILL');
    const interrupted = await tip(crashTarget);
    assert.equal(await at(crashTarget, 'rev-parse', `${interrupted}^1`), base);
    const interruptedAttempts = receipts(crashState);
    assert.equal(interruptedAttempts.length, 1);
    const [crashEvidence] = interruptedAttempts;
    passedReceipt(join(crashEvidence, 'health.json'));
    await queue(crashTarget, crashState, offline);
    assert.equal(await invoke(['status', crashTarget], offline), `main ${interrupted}`);
    const afterCrash = receipts(crashState);
    const recovered = afterCrash.find(path => path !== crashEvidence);
    assert.ok(afterCrash.length === 2 && recovered);
    assert.deepEqual(readdirSync(recovered), ['replay.json']);
    passedReceipt(join(recovered, 'replay.json'));
    assert.equal(readFileSync(calls, 'utf8'), providerCalls);
    console.log('PASS TypeScriptQueueAbruptRefAdvanceReplay');

    const rejectedTarget = join(directory, 'rejected.git');
    await seedTarget(rejectedTarget);
    for (const { name, verdict, diagnostic } of [
      { name: 'malformed', verdict: '{"accept":true}', diagnostic: 'Invalid independent verdict after reviewer retry' },
      { name: 'rejected', verdict: '{"accept":false,"reason":"Fixture declined."}', diagnostic: 'Fixture declined.' },
    ]) {
      const rejectedState = join(directory, name);
      setVerdict(verdict);
      assert.ok((await queue(rejectedTarget, rejectedState, env, 1)).includes(diagnostic));
      assert.equal(await invoke(['status', rejectedTarget], offline), `main ${base}`);
      const rejectedAttempts = receipts(rejectedState);
      assert.equal(rejectedAttempts.length, 1);
      const [rejected] = rejectedAttempts;
      assert.deepEqual(readdirSync(rejected).sort(), [
        'candidate.diff', 'gate.json', ...(name === 'malformed' ? ['review-retry.json'] : []), 'review.json',
      ]);
      passedReceipt(join(rejected, 'gate.json'));
      assert.equal(readFileSync(join(rejected, 'review.json'), 'utf8'), verdict);
      assert.equal(readFileSync(calls, 'utf8'), providerCalls + (name === 'malformed' ? `${reviewer}\n` : ''));
    }
    console.log('PASS TypeScriptQueueReviewRejection');
  } finally {
    rmSync(directory, { recursive: true });
  }
}
