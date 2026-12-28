import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { CommandStalledError, runCommand, workspaceProgress } from './native_command.ts';
import { providerFailure } from './native_connectivity.ts';
import type { Route } from './native_contracts.ts';
import { EngineFailure } from './native_failures.ts';
import { executable } from './native_git.ts';
import { workspacePlanAnswer } from './native_inference.ts';

const timeoutSeconds = 600;
const launcher = [
  'IFS= read -r COPILOT_GITHUB_TOKEN || exit 98',
  'export COPILOT_GITHUB_TOKEN',
  'exec timeout --kill-after=5 "$@"',
].join('\n');

function physicalPath(value: string | undefined, variable: string): string {
  if (!value || !isAbsolute(value) || realpathSync.native(value) !== value || /[,\u0000\r\n]/.test(value)) {
    throw new Error(`Workspace builder requires a canonical absolute path in ${variable}`);
  }
  return value;
}

function bind(source: string, target: string, readonly = false) {
  if (/[,\u0000\r\n]/.test(source)) throw new Error('Unsupported workspace bind path');
  return `type=bind,source=${source},target=${target}${readonly ? ',readonly' : ''}`;
}

export async function runCopilotWorkspaceBuilder(workspace: string, session: string, prompt: string, route: Route<'copilot'>,
  report?: (value: 'write-reported' | 'tool-failure-reported' | 'unknown') => void) {
  const output = await runWorkspace(workspace, session, prompt, route, 'build');
  if (report) report((await import('./native_workspace_evidence.ts')).workspaceReport(output));
}

export async function runCopilotWorkspacePlanner(workspace: string, session: string, prompt: string, route: Route<'copilot'>) {
  const output = await runWorkspace(workspace, session, prompt, route, 'plan');
  return workspacePlanAnswer(output, route.model);
}

async function runWorkspace(workspace: string, session: string, prompt: string, route: Route<'copilot'>, role: 'build' | 'plan') {
  const planning = role === 'plan';
  const socket = physicalPath(process.env.MAXXING_WORKSPACE_DOCKER_SOCKET, 'MAXXING_WORKSPACE_DOCKER_SOCKET');
  const copilot = physicalPath(process.env.MAXXING_WORKSPACE_COPILOT, 'MAXXING_WORKSPACE_COPILOT');
  const image = process.env.MAXXING_WORKSPACE_IMAGE;
  const token = process.env.COPILOT_GITHUB_TOKEN;
  if (!lstatSync(socket).isSocket()) throw new Error('Workspace builder requires a local Docker socket');
  if (!lstatSync(copilot).isFile()) throw new Error('Workspace builder requires a trusted physical Linux Copilot binary');
  if (!image || !/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Workspace builder requires a pinned local image ID in MAXXING_WORKSPACE_IMAGE');
  if (!token || /[\u0000\r\n]/.test(token)) throw new Error('Workspace builder requires COPILOT_GITHUB_TOKEN');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(route.model) || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(route.effort)) {
    throw new Error('Invalid workspace builder route');
  }
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (!uid || gid === undefined) throw new Error('Workspace builder requires a non-root POSIX user');

  const env = { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: session };
  const docker = ['docker', '--config', session, '--host', `unix://${socket}`];
  const name = `maxxing-workspace-${randomUUID()}`;
  const config = ['HOME=/tmp', 'COPILOT_HOME=/tmp', 'COPILOT_CACHE_HOME=/tmp',
    'COPILOT_PLUGIN_DIR_ONLY=true', 'COPILOT_DISABLE_LOGIN_SHELL_ENV=true'];
  const tools = ['view', 'glob', 'grep'];
  if (!planning) tools.push('edit', 'create', 'apply_patch');
  // The token travels over attach, not in Docker's persistent container configuration.
  const args = [...docker, 'run', '--name', name, '--pull=never', '--rm', '--interactive',
    '--init', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128',
    '--no-healthcheck', '--log-driver=none', '--user', `${uid}:${gid}`,
    '--tmpfs', '/tmp:rw,exec,nosuid,nodev,mode=1777,size=768m',
    '--mount', bind(copilot, '/provider/copilot', true),
    '--mount', bind(workspace, '/workspace', planning),
    ...(planning ? [] : ['--mount', bind(join(workspace, '.git'), '/workspace/.git', true)]),
    '--workdir', '/workspace', '--entrypoint', '/bin/sh', ...config.flatMap(value => ['--env', value]), image,
    '-c', launcher, 'maxxing', String(timeoutSeconds), '/provider/copilot',
    '--model', route.model, '--reasoning-effort', route.effort, '--silent', '--output-format', 'json',
    '--stream', 'off', '--no-auto-update', '--no-custom-instructions', '--no-bash-env', '--no-ask-user',
    '--disable-builtin-mcps', '--disable-client-telemetry', '--sync-session=off', '--disallow-temp-dir',
    '--allow-tool=read', planning ? '--deny-tool=write' : '--allow-tool=write', '--available-tools', ...tools,
    '--secret-env-vars=COPILOT_GITHUB_TOKEN', '--max-ai-credits', '30', '-p', prompt];
  try {
    const result = await runCommand(args, {
      cwd: session, env, stdin: Buffer.from(`${token}\n`), timeoutMs: (timeoutSeconds + 20) * 1000, maxOutputBytes: 2 * 1024 * 1024,
      silenceTimeoutMs: 240_000,
      progress: planning ? undefined : workspaceProgress(workspace, executable, {
        PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0',
      }, 180_000),
    });
    if (result.termination !== 'exit' || result.code !== 0) {
      if (result.termination === 'hung' || result.termination === 'livelock' || result.termination === 'timeout') {
        throw new CommandStalledError(result.termination);
      }
      throw new EngineFailure(providerFailure(result.stderr.toString('utf8')) ??
        (result.termination === 'signal' ? 'interrupted' : 'provider-outage'),
      `Workspace Copilot failed (${result.termination}, ${result.code ?? result.signal ?? 'no status'})`);
    }
    if (planning && result.stdout.includes(token)) throw new Error('Workspace planner returned a provider credential');
    return result.stdout;
  } catch (error) {
    const cleanup = await runCommand([...docker, 'rm', '--force', name], {
      cwd: session, env, timeoutMs: 15_000, maxOutputBytes: 4096,
    });
    const gone = cleanup.termination === 'exit' && (cleanup.code === 0 ||
      cleanup.code === 1 && cleanup.stderr.toString().trim() === `Error response from daemon: No such container: ${name}`);
    if (!gone) throw new AggregateError([error], 'Workspace Copilot failed and container cleanup could not be confirmed');
    throw error;
  }
}
