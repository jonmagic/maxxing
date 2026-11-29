import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from './native_command.ts';

type Route = { provider: 'openai' | 'copilot'; model: string; effort: string };
type RecordValue = Record<string, unknown>;
const outputCap = 1024 * 1024;
const promptCaps = { openai: 48000, copilot: 72000 };
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function requireReply(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid inference reply');
}

function record(value: unknown): RecordValue {
  requireReply(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as RecordValue;
}

function keys(value: RecordValue, allowed: string): void {
  const names = new Set(allowed.split(' '));
  requireReply(Object.keys(value).every(key => names.has(key)));
}

function optionalStrings(value: RecordValue, names: string): void {
  for (const name of names.split(' ')) {
    requireReply(!Object.hasOwn(value, name) || typeof value[name] === 'string');
  }
}

function empty(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function modelIdentity(value: RecordValue, model: string): void {
  for (const name of ['model', 'selectedModel', 'modelId', 'modelName', 'requestedModel', 'resolvedModel', 'actualModel']) {
    requireReply(!Object.hasOwn(value, name) || value[name] === model);
  }
}

// Metadata may contain passive nested records but must never carry an action or error payload.
function metadata(value: unknown, model: string): void {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (item === null || typeof item !== 'object') continue;
    if (Array.isArray(item)) {
      for (const child of item) pending.push(child);
      continue;
    }
    const fields = record(item);
    modelIdentity(fields, model);
    for (const [key, child] of Object.entries(fields)) {
      requireReply(!/^(?:__proto__|constructor|prototype|error(?:s|Code|Message)?|tool(?:s|Calls?|Requests?|Results?|Executions?|Definitions?|Inventory)?|serverTools|availableTools|mcpServers|functionCalls?|command(?:Line)?|arguments)$/i.test(key));
      requireReply(key !== 'type' || typeof child !== 'string' || !/tool|function.call|error|command|mcp/i.test(child));
      pending.push(child);
    }
  }
}

function events(bytes: Buffer): RecordValue[] {
  requireReply(bytes.length > 0 && bytes.length <= outputCap);
  const lines = decoder.decode(bytes).split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map(line => record(JSON.parse(line) as unknown));
}

const passive = new Set(['session.info', 'instruction.update', 'user.message',
  'assistant.turn_start', 'model.call_start', 'model.call_finished', 'model.call_final_result',
  'assistant.turn_end', 'session.usage_checkpoint', 'assistant.idle']);

function copilotAnswer(bytes: Buffer, model: string): string {
  let answer: string | undefined;
  let started = false;
  let terminal = false;
  for (const event of events(bytes)) {
    requireReply(!terminal);
    if (event.type === 'result') {
      keys(event, 'type timestamp sessionId exitCode usage');
      requireReply(answer !== undefined && event.exitCode === 0 && nonblank(event.timestamp) && nonblank(event.sessionId));
      metadata(record(event.usage), model);
      terminal = true;
      continue;
    }
    keys(event, 'type data id timestamp parentId ephemeral');
    requireReply(Object.hasOwn(event, 'id') && nonblank(event.id) &&
      Object.hasOwn(event, 'timestamp') && nonblank(event.timestamp) &&
      Object.hasOwn(event, 'parentId') && (event.parentId === null || nonblank(event.parentId)));
    requireReply(!Object.hasOwn(event, 'ephemeral') || typeof event.ephemeral === 'boolean');
    const data = record(event.data);
    modelIdentity(data, model);
    switch (event.type) {
      case 'session.start':
        requireReply(!started && answer === undefined);
        started = true;
        metadata(data, model);
        break;
      case 'session.tools_updated':
        keys(data, 'model');
        requireReply(data.model === model);
        break;
      case 'session.mcp_servers_loaded':
        keys(data, 'servers');
        requireReply(Array.isArray(data.servers));
        for (const entry of data.servers) {
          const server = record(entry);
          keys(server, 'name status source');
          requireReply(typeof server.name === 'string' && server.status === 'disabled');
          optionalStrings(server, 'source');
        }
        break;
      case 'assistant.reasoning':
        keys(data, 'model content reasoningId turnId apiCallId rte isByok');
        requireReply(data.model === model && typeof data.content === 'string');
        optionalStrings(data, 'reasoningId turnId apiCallId');
        for (const flag of ['rte', 'isByok']) {
          requireReply(!Object.hasOwn(data, flag) || typeof data[flag] === 'boolean');
        }
        break;
      case 'assistant.message': {
        keys(data, 'model content phase toolRequests serverTools messageId turnId apiCallId rte isByok originatingMessageId providerId interactionId reasoningOpaque reasoningText reasoningBlocks');
        optionalStrings(data, 'messageId turnId apiCallId originatingMessageId providerId interactionId reasoningOpaque reasoningText');
        for (const flag of ['rte', 'isByok']) {
          requireReply(!Object.hasOwn(data, flag) || typeof data[flag] === 'boolean');
        }
        requireReply(data.model === model && typeof data.content === 'string' && empty(data.toolRequests));
        if (Object.hasOwn(data, 'reasoningBlocks')) {
          requireReply(Array.isArray(data.reasoningBlocks));
          metadata(data.reasoningBlocks, model);
        }
        if (Object.hasOwn(data, 'serverTools') && !empty(data.serverTools)) {
          requireReply(data.phase === 'final');
          const tools = record(data.serverTools);
          keys(tools, 'provider');
          requireReply(nonblank(tools.provider));
        }
        requireReply(answer === undefined);
        if (!Object.hasOwn(data, 'phase') && data.content === '') break;
        requireReply((data.phase === 'final' || !Object.hasOwn(data, 'phase')) && nonblank(data.content));
        answer = data.content;
        break;
      }
      default:
        requireReply(typeof event.type === 'string' && passive.has(event.type));
        metadata(data, model);
    }
  }
  requireReply(terminal && answer !== undefined);
  return answer;
}

function codexAnswer(bytes: Buffer, last: Buffer, model: string): string {
  const log = events(bytes);
  requireReply(log.length >= 4 && last.length <= outputCap);
  const [thread, turn] = log;
  keys(thread, 'type thread_id model');
  keys(turn, 'type model');
  requireReply(thread.type === 'thread.started' && nonblank(thread.thread_id) && turn.type === 'turn.started');
  modelIdentity(thread, model);
  modelIdentity(turn, model);
  const completed = log[log.length - 1];
  keys(completed, 'type usage model');
  requireReply(completed.type === 'turn.completed');
  modelIdentity(completed, model);
  const usage = record(completed.usage);
  keys(usage, 'input_tokens cached_input_tokens output_tokens');
  for (const count of Object.values(usage)) {
    requireReply(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0);
  }
  let answer: string | undefined;
  const ids = new Set<string>();
  for (let index = 2; index < log.length - 1; index++) {
    const event = log[index];
    keys(event, 'type item model');
    modelIdentity(event, model);
    requireReply(event.type === 'item.completed');
    const item = record(event.item);
    keys(item, 'type id text model');
    modelIdentity(item, model);
    requireReply(nonblank(item.id) && !ids.has(item.id) && typeof item.text === 'string');
    ids.add(item.id);
    if (index === log.length - 2) {
      requireReply(item.type === 'agent_message' && nonblank(item.text));
      answer = item.text;
    } else {
      requireReply(item.type === 'reasoning');
    }
  }
  requireReply(answer !== undefined && decoder.decode(last) === answer && Buffer.from(answer, 'utf8').equals(last));
  return answer;
}

async function readAnswer(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    requireReply(stat.isFile() && stat.nlink === 1 && stat.size <= outputCap);
    const bytes = Buffer.alloc(outputCap + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, used);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    requireReply(used === stat.size);
    return bytes.subarray(0, used);
  } finally {
    await file.close();
  }
}

export async function runInference(route: Route, prompt: string): Promise<string> {
  const { provider, model, effort } = route;
  if ((provider !== 'openai' && provider !== 'copilot') ||
      typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(model) ||
      typeof effort !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(effort) ||
      typeof prompt !== 'string') throw new TypeError('Invalid inference input');
  if (Buffer.byteLength(prompt, 'utf8') > promptCaps[provider]) throw new Error('Inference prompt exceeds provider byte limit');
  const stdin = Buffer.from(prompt, 'utf8');
  let workspace: string | undefined;
  try {
    workspace = await mkdtemp(join(await realpath(tmpdir()), 'maxxing-inference-'));
    const home = join(workspace, 'home');
    const cache = join(workspace, 'cache');
    const temp = join(workspace, 'tmp');
    for (const directory of [home, cache, temp]) await mkdir(directory, { mode: 0o700 });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      LC_ALL: 'C', HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
      XDG_STATE_HOME: home, XDG_CACHE_HOME: cache, TMPDIR: temp,
    };
    const credentials = provider === 'openai' ? ['OPENAI_API_KEY', 'CODEX_API_KEY'] :
      ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'];
    for (const name of credentials) {
      const value = process.env[name];
      if (value) env[name] = value;
    }
    const last = join(workspace, 'answer');
    let argv: string[];
    if (provider === 'openai') {
      env.CODEX_HOME = home;
      argv = ['codex', 'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral',
        '--skip-git-repo-check', '--sandbox', 'read-only', '--disable', 'shell_tool',
        '--disable', 'hooks', '--disable', 'plugins', '--disable', 'multi_agent_v2',
        '--enable', 'skip_host_skill_discovery', '-c', 'approval_policy=never', '-c', 'web_search=disabled',
        '-c', `model_reasoning_effort=${effort}`, '--model', model, '--color', 'never', '--json',
        '--output-last-message', last, '-'];
    } else {
      Object.assign(env, {
        COPILOT_HOME: home, COPILOT_CACHE_HOME: cache, COPILOT_PLUGIN_DIR_ONLY: 'true',
        COPILOT_DISABLE_LOGIN_SHELL_ENV: 'true',
      });
      argv = ['copilot', '--model', model, '--reasoning-effort', effort, '--silent', '--output-format', 'json',
        '--stream', 'off', '--no-color', '--no-auto-update', '--no-custom-instructions', '--no-bash-env',
        '--no-ask-user', '--disable-builtin-mcps', '--sync-session=off', '--available-tools=maxxing_no_tools',
        '--deny-tool=shell', '--deny-tool=read', '--deny-tool=write', '--deny-tool=url', '--deny-tool=memory',
        '--disallow-temp-dir', '--max-ai-credits', '30'];
    }
    const result = await runCommand(argv, { cwd: workspace, env, stdin, timeoutMs: 120000, maxOutputBytes: outputCap });
    requireReply(result.termination === 'exit' && result.code === 0 && result.signal === null);
    const answer = provider === 'openai'
      ? codexAnswer(result.stdout, await readAnswer(last), model)
      : copilotAnswer(result.stdout, model);
    for (const name of credentials) requireReply(!env[name] || !answer.includes(env[name]));
    return answer;
  } catch {
    throw new Error('Native inference failed');
  } finally {
    if (workspace !== undefined) {
      try {
        await rm(workspace, { recursive: true });
      } catch {
        throw new Error('Native inference workspace cleanup failed');
      }
    }
  }
}

export function validateInferenceFixture(): void {
  const jsonl = (log: unknown[]) => Buffer.from(log.map(event => JSON.stringify(event)).join('\n') + '\n');
  const model = 'fixture-model';
  const timestamp = '2026-01-01T00:00:00Z';
  const event = (type: string, data: RecordValue) => ({ type, data, id: type, timestamp, parentId: null });
  const message = { model, content: 'answer', phase: 'final', toolRequests: [], serverTools: { provider: 'fixture' },
    originatingMessageId: 'message', providerId: 'fixture', interactionId: 'interaction', reasoningOpaque: 'opaque',
    reasoningText: 'not an answer', reasoningBlocks: [{ type: 'text', text: 'not an answer' }] };
  const reasoning = event('assistant.reasoning', { model, content: 'not an answer', reasoningId: 'r', rte: false });
  const result = { type: 'result', timestamp, sessionId: 'fixture', exitCode: 0, usage: {} };
  const log: RecordValue[] = [
    event('session.start', { selectedModel: model, reasoningEffort: 'low', version: 1, producer: 'copilot',
      copilotVersion: '1', startTime: timestamp, contextTier: 'default', autoTier: false, sessionLimits: {},
      context: { cwd: '/fixture' }, alreadyInUse: false, remoteSteerable: false }),
    event('session.tools_updated', { model }),
    event('session.mcp_servers_loaded', { servers: [{ name: 'fixture', status: 'disabled', source: 'builtin' }] }),
    ...['session.info', 'instruction.update', 'user.message', 'assistant.turn_start', 'model.call_start',
      'model.call_finished', 'model.call_final_result'].map(type => event(type, {})),
    reasoning,
    event('assistant.message', { model, content: '', toolRequests: [] }),
    event('assistant.message', message),
    reasoning,
    ...['assistant.turn_end', 'session.usage_checkpoint', 'assistant.idle'].map(type => event(type, {})),
    result,
  ];
  assert.equal(copilotAnswer(jsonl(log), model), 'answer');
  for (const field of ['type', 'data', 'id', 'timestamp', 'parentId']) {
    const incomplete: RecordValue = event('assistant.message', message);
    delete incomplete[field];
    assert.throws(() => copilotAnswer(jsonl(log.with(12, incomplete)), model), /Invalid inference reply/, `Missing ${field}`);
  }
  for (const field of ['id', 'timestamp', 'parentId']) {
    const blank = { ...event('assistant.message', message), [field]: ' ' };
    assert.throws(() => copilotAnswer(jsonl(log.with(12, blank)), model), /Invalid inference reply/, `Blank ${field}`);
  }
  for (const [index, replacement] of [
    [1, event('session.tools_updated', {})],
    [2, event('session.mcp_servers_loaded', { servers: [{ name: 'fixture', status: 'enabled' }] })],
    [12, event('assistant.message', { ...message, model: 'wrong' })],
    [12, event('assistant.message', { ...message, toolRequests: [{ name: 'shell' }] })],
    [12, event('assistant.message', { ...message, serverTools: [{ provider: 'fixture' }] })],
    [10, event('assistant.reasoning', { model, content: 'reasoning', toolRequests: [] })],
    [log.length - 1, { ...result, exitCode: 1 }],
  ] as const) {
    assert.throws(() => copilotAnswer(jsonl(log.with(index, replacement)), model), /Invalid inference reply/);
  }
  assert.throws(() => copilotAnswer(jsonl([...log, reasoning]), model), /Invalid inference reply/);
  const codex = [{ type: 'thread.started', thread_id: 'fixture' }, { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'reasoning', id: 'r', text: 'not an answer' } },
    { type: 'item.completed', item: { type: 'agent_message', id: 'a', text: 'answer' } },
    { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }];
  assert.equal(codexAnswer(jsonl(codex), Buffer.from('answer'), model), 'answer');
  assert.throws(() => codexAnswer(jsonl(codex), Buffer.from('answer\n'), model), /Invalid inference reply/);
  assert.throws(() => codexAnswer(jsonl(codex.with(2,
    { type: 'item.completed', item: { type: 'command_execution', id: 'r', text: 'unsafe' } })),
  Buffer.from('answer'), model), /Invalid inference reply/);
}
