import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand, type CommandOptions, type CommandResult } from './native_command.ts';
import { providerFailure } from './native_connectivity.ts';
import type { FailureCategory } from './native_failures.ts';

type Route = { provider: 'openai' | 'copilot' | 'claude'; model: string; effort: string };

export class NativeInferenceError extends Error {
  readonly category: FailureCategory;
  constructor(message: string, category: FailureCategory = 'provider-outage') {
    super(message);
    this.category = category;
  }
}
type RecordValue = Record<string, unknown>;
export type TokenUsage = { inputTokens: number | null; cachedInputTokens: number | null; outputTokens: number | null;
  reasoningTokens?: number | null };
export type InferenceReport = { latencyMs: number; usage: TokenUsage };

function claudeUsage(stdout: string): TokenUsage {
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  try {
    const usage = (JSON.parse(stdout) as { usage?: Record<string, unknown> | null }).usage;
    return { inputTokens: count(usage?.input_tokens), cachedInputTokens: count(usage?.cache_read_input_tokens),
      outputTokens: count(usage?.output_tokens), reasoningTokens: count(usage?.reasoning_tokens ?? usage?.reasoning_output_tokens) };
  } catch {
    return { inputTokens: null, cachedInputTokens: null, outputTokens: null, reasoningTokens: null };
  }
}
const outputCap = 1024 * 1024;
const timeoutSeconds = 600;
const timeoutMs = timeoutSeconds * 1000;
const promptCaps = { openai: 48000, copilot: 72000 };
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const credentialNames = {
  openai: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
  copilot: ['COPILOT_GITHUB_TOKEN'],
  claude: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
} as const;

export function claudeInvocation(model: string, prompt: string, workspace: string, sourceEnv: Readonly<NodeJS.ProcessEnv>): {
  argv: string[]; cwd: string; input: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxOutputBytes: number;
} {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', ...credentialNames.claude]) {
    const value = sourceEnv[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    argv: ['claude', '-p', '--output-format', 'json', '--model', model, '--tools', '',
      '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands'],
    cwd: workspace, input: prompt, env, timeoutMs, maxOutputBytes: outputCap,
  };
}

export function openAiPromptLimit(): number {
  return promptCaps.openai;
}

export function claudePromptFits(prompt: string): boolean {
  return Buffer.byteLength(prompt, 'utf8') <= 72000;
}

export function parseClaudeReply(stdout: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const reply = record(value);
  if (!['type', 'subtype', 'is_error', 'result'].every(key => Object.hasOwn(reply, key))) return null;
  const { type, subtype, is_error, result } = reply;
  return type === 'result' && subtype === 'success' && is_error === false && typeof result === 'string' ? result : null;
}

function providerEnvironment(provider: Exclude<Route['provider'], 'claude'>, parent: Readonly<Record<string, string | undefined>>,
  home: string, cache: string, temp: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: parent.PATH ?? '/usr/bin:/bin', HOME: parent.HOME ?? home, TMPDIR: temp,
  };
  for (const name of ['USER', 'LOGNAME', 'LANG', 'LC_ALL']) {
    const value = parent[name];
    if (value !== undefined) env[name] = value;
  }
  for (const name of credentialNames[provider]) {
    const value = parent[name];
    if (value) env[name] = value;
  }
  if (provider === 'openai') {
    if (parent.CODEX_HOME !== undefined) env.CODEX_HOME = parent.CODEX_HOME;
  } else {
    Object.assign(env, {
      COPILOT_HOME: home, COPILOT_CACHE_HOME: cache, COPILOT_PLUGIN_DIR_ONLY: 'true',
      COPILOT_DISABLE_LOGIN_SHELL_ENV: 'true',
    });
  }
  return env;
}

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

const usageFingerprints = new Set([
  'system:tool_efficiency', 'system:tool_instructions', 'system:tool_intro',
  'tools.order', 'githubMcpUserOverride', 'toolInstructions',
]);

// Metadata may contain passive nested records but must never carry an action or error payload.
function metadata(value: unknown, model: string, usageCheckpoint = false): void {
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
      if (usageCheckpoint) {
        if (key === 'tools' && empty(child)) continue;
        if ((key === 'tool_count' || key === 'tool_tokens' || key === 'tools_truncated') && child === 0) continue;
        if (key === 'advisor_tool' && child === false) continue;
        if (usageFingerprints.has(key) && typeof child === 'string' &&
            child.length === 12 && /^[0-9a-f]{12}$/i.test(child)) continue;
      }
      requireReply(!/tool|mcp|function[^a-z0-9]*call|command/i.test(key) &&
        !/^(?:__proto__|constructor|prototype|error(?:s|Code|Message)?|arguments)/i.test(key));
      if (key.toLowerCase() === 'type' && typeof child === 'string') {
        requireReply(!/tool|functioncall|error|command|mcp/i.test(child.replace(/[^a-z0-9]/gi, '')));
      }
      pending.push(child);
    }
  }
}

function eventLines(bytes: Buffer): string[] {
  requireReply(bytes.length > 0 && bytes.length <= outputCap);
  const lines = decoder.decode(bytes).split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function events(bytes: Buffer): RecordValue[] {
  return eventLines(bytes).map(line => record(JSON.parse(line) as unknown));
}

function exactInteger(source: string): boolean {
  const [mantissa, exponent = '0'] = source.split(/[eE]/);
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = whole.replace(/^-/, '') + fraction;
  let end = digits.length;
  while (end > 0 && digits[end - 1] === '0') end--;
  return end === 0 || Number(exponent) >= fraction.length - (digits.length - end);
}

const passive = new Set(['session.info', 'session.indexed_search', 'instruction.update', 'user.message',
  'assistant.turn_start', 'model.call_start', 'model.call_finished', 'model.call_final_result',
  'assistant.turn_end', 'session.usage_checkpoint', 'assistant.idle']);

// Workspace planning permits intermediate tool turns, unlike tool-free review.
export function workspacePlanAnswer(bytes: Buffer, model: string): string {
  const log = events(bytes);
  const result = log.pop();
  requireReply(result?.type === 'result' && result.exitCode === 0);
  let answer: string | undefined;
  for (const event of log) {
    requireReply(event.type !== 'result' && event.type !== 'session.error');
    if (event.type !== 'assistant.message') continue;
    const data = record(event.data);
    requireReply(answer === undefined && data.model === model);
    if (data.phase === 'commentary' || Array.isArray(data.toolRequests) && data.toolRequests.length) continue;
    if (data.phase === undefined && data.content === '') continue;
    requireReply((data.phase === 'final' || data.phase === 'final_answer' || data.phase === undefined) &&
      empty(data.toolRequests) && nonblank(data.content));
    answer = data.content;
  }
  requireReply(answer !== undefined);
  return answer;
}

function copilotAnswer(bytes: Buffer, model: string, report?: (usage: TokenUsage) => void): string {
  let outputTokens: number | null = null;
  const inexactIntegers = new WeakSet<object>();
  // Check the original decimal before rounding can hide a fractional part.
  const log = eventLines(bytes).map(line => record(JSON.parse(line,
    function (this: object, key: string, value: unknown, context?: { source?: string }) {
      if ((key === 'chunkIndex' || key === 'chunkCount' || key === 'outputTokens') && typeof value === 'number' &&
          (context?.source === undefined || !exactInteger(context.source))) inexactIntegers.add(this);
      return value;
    }) as unknown));
  let answer: string | undefined;
  let started = false;
  let terminal = false;
  for (const event of log) {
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
      case 'session.extensions_loaded':
        keys(data, 'extensions');
        requireReply(empty(data.extensions));
        break;
      case 'session.skills_loaded':
        keys(data, 'skills warnings errors');
        requireReply(Array.isArray(data.skills) && Array.isArray(data.warnings) && empty(data.errors));
        for (const entry of data.skills) {
          const skill = record(entry);
          optionalStrings(skill, 'commandName path');
          const { commandName, ...details } = skill;
          metadata(details, model);
        }
        metadata(data.warnings, model);
        break;
      case 'session.custom_agents_updated':
        keys(data, 'agents warnings errors');
        requireReply(empty(data.agents) && Array.isArray(data.warnings) && empty(data.errors));
        metadata(data.warnings, model);
        break;
      case 'assistant.reasoning_delta':
        keys(data, 'reasoningId deltaContent');
        requireReply(typeof data.reasoningId === 'string' && typeof data.deltaContent === 'string');
        break;
      case 'assistant.message_start':
        keys(data, 'messageId phase');
        requireReply(typeof data.messageId === 'string');
        optionalStrings(data, 'phase');
        break;
      case 'assistant.message_delta':
        keys(data, 'messageId deltaContent');
        requireReply(typeof data.messageId === 'string' && typeof data.deltaContent === 'string');
        break;
      case 'assistant.reasoning':
        keys(data, 'model content reasoningId turnId apiCallId rte isByok');
        requireReply(typeof data.content === 'string');
        optionalStrings(data, 'reasoningId turnId apiCallId');
        for (const flag of ['rte', 'isByok']) {
          requireReply(!Object.hasOwn(data, flag) || typeof data[flag] === 'boolean');
        }
        break;
      case 'assistant.message': {
        keys(data, 'model content phase toolRequests serverTools messageId turnId apiCallId rte isByok originatingMessageId providerId interactionId reasoningOpaque reasoningText reasoningBlocks chunkIndex chunkCount outputTokens requestId');
        optionalStrings(data, 'messageId turnId apiCallId originatingMessageId providerId interactionId reasoningOpaque reasoningText requestId');
        for (const flag of ['rte', 'isByok']) {
          requireReply(!Object.hasOwn(data, flag) || typeof data[flag] === 'boolean');
        }
        requireReply(data.model === model && typeof data.content === 'string' && empty(data.toolRequests));
        if (Object.hasOwn(data, 'outputTokens')) {
          requireReply(!inexactIntegers.has(data) && typeof data.outputTokens === 'number' &&
            Number.isSafeInteger(data.outputTokens) && data.outputTokens >= 0);
          outputTokens = (outputTokens ?? 0) + data.outputTokens;
        }
        if (Object.hasOwn(data, 'chunkIndex') || Object.hasOwn(data, 'chunkCount')) {
          const { chunkIndex, chunkCount } = data;
          requireReply(!inexactIntegers.has(data) && typeof chunkIndex === 'number' && typeof chunkCount === 'number' &&
            Number.isSafeInteger(chunkIndex) && Number.isSafeInteger(chunkCount) && chunkIndex >= 0 && chunkIndex < chunkCount);
        }
        if (Object.hasOwn(data, 'reasoningBlocks')) {
          requireReply(data.reasoningBlocks !== null && typeof data.reasoningBlocks === 'object');
          metadata(data.reasoningBlocks, model);
        }
        const finalPhase = data.phase === 'final' || data.phase === 'final_answer';
        const placeholder = !Object.hasOwn(data, 'phase') && data.content === '';
        if (Object.hasOwn(data, 'serverTools') && !empty(data.serverTools)) {
          requireReply(finalPhase || placeholder);
          const tools = record(data.serverTools);
          keys(tools, 'provider');
          requireReply(Object.hasOwn(tools, 'provider') && nonblank(tools.provider));
        }
        requireReply(answer === undefined);
        if (placeholder) break;
        requireReply((finalPhase || !Object.hasOwn(data, 'phase')) && nonblank(data.content));
        answer = data.content;
        break;
      }
      default:
        requireReply(typeof event.type === 'string' && passive.has(event.type));
        metadata(data, model, event.type === 'session.usage_checkpoint');
    }
  }
  requireReply(terminal && answer !== undefined);
  report?.({ inputTokens: null, cachedInputTokens: null, outputTokens, reasoningTokens: null });
  return answer;
}

// Keep provider text and tool names out of errors and repeated-failure signatures.
class UnexpectedTool extends Error {
  constructor(plan: boolean) { super(plan ? 'unexpected planning tool' : 'unexpected tool call'); }
}

// A successful CLI turn may begin with reconnect notices and one transport switch.
// Consume only a bounded, ordered prefix before any reasoning or messages.
function afterTransport(rows: RecordValue[], end: number, ids: Set<string>) {
  let index = 2;
  let retry = 0;
  for (; index < end && index < 13; index++) {
    const row = rows[index];
    if (row.type === 'error') {
      keys(row, 'type message');
      requireReply(typeof row.message === 'string');
      const match = /^Reconnecting\.\.\. ([1-5])\/5 \((?:stream disconnected before completion: |unexpected status 50[234] )[^\r\n]+\)$/.exec(row.message);
      requireReply(match && (Number(match[1]) === retry + 1 || (index === 2 && match[1] === '2')));
      retry = Number(match[1]);
      continue;
    }
    if (row.type !== 'item.completed' || record(row.item).type !== 'error') break;
    keys(row, 'type item');
    const item = record(row.item);
    keys(item, 'type id message severity');
    requireReply(retry === 5 && !ids.size && nonblank(item.id) && item.severity === 'warning' && typeof item.message === 'string' &&
      /^Falling back from WebSockets to HTTPS transport\. stream disconnected before completion: \S[^\r\n]*$/.test(item.message));
    retry = 0;
    ids.add(item.id);
  }
  return index;
}

function codexAnswer(bytes: Buffer, last: Buffer, model: string, report?: (usage: TokenUsage) => void): string {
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
  keys(usage, 'input_tokens cached_input_tokens cache_write_input_tokens output_tokens reasoning_output_tokens');
  for (const count of Object.values(usage)) {
    requireReply(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0);
  }
  requireReply(['input_tokens', 'cached_input_tokens', 'output_tokens'].every(name => Object.hasOwn(usage, name)));
  report?.({ inputTokens: usage.input_tokens as number, cachedInputTokens: usage.cached_input_tokens as number,
    outputTokens: usage.output_tokens as number,
    reasoningTokens: Object.hasOwn(usage, 'reasoning_output_tokens') ? usage.reasoning_output_tokens as number : null });
  let answer: string | undefined;
  const ids = new Set<string>();
  let commentary = false;
  for (let index = afterTransport(log, log.length - 2, ids); index < log.length - 1; index++) {
    const event = log[index];
    keys(event, 'type item model');
    modelIdentity(event, model);
    requireReply(event.type === 'item.completed');
    const item = record(event.item);
    if (item.type === 'tool_call') throw new UnexpectedTool(item.tool === 'update_plan');
    keys(item, 'type id text model phase');
    modelIdentity(item, model);
    requireReply(nonblank(item.id) && !ids.has(item.id) && typeof item.text === 'string');
    ids.add(item.id);
    if (index === log.length - 2) {
      requireReply(item.type === 'agent_message' && nonblank(item.text) && (item.phase === 'final_answer' || (!commentary && !Object.hasOwn(item, 'phase'))));
      answer = item.text;
    } else if (item.type === 'agent_message' && item.phase === 'commentary') {
      requireReply(nonblank(item.text));
      commentary = true;
    } else {
      requireReply(item.type === 'reasoning' && !Object.hasOwn(item, 'phase'));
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

type CommandArgs = Parameters<typeof runCommand>;
type InferenceSeams = {
  sourceEnv: () => Readonly<NodeJS.ProcessEnv>;
  createWorkspace: () => Promise<string>;
  makeDirectory: (path: string) => Promise<void>;
  removeWorkspace: (path: string) => Promise<void>;
  readAnswer: (path: string) => Promise<Buffer>;
  command: typeof runCommand;
};

function commandOptions(cwd: string, env: CommandOptions['env'], input: string): CommandOptions {
  return { cwd, env, stdin: Buffer.from(input, 'utf8'), timeoutMs, silenceTimeoutMs: 180_000, maxOutputBytes: outputCap };
}

function commandFailure({ termination, code, signal }: CommandResult): string | null {
  if (termination === 'timeout') return `timed out after ${timeoutSeconds} seconds`;
  if (termination === 'hung' || termination === 'livelock') return termination;
  if (termination === 'signal') return `killed by signal ${signal}`;
  if (termination !== 'exit') return 'output over the byte limit';
  if (signal !== null) return `killed by signal ${signal}`;
  if (code === null) return 'invalid reply';
  return code === 0 ? null : `exited with status ${code}`;
}

function inferenceWith(seams: InferenceSeams) {
  return async function runInference(route: Route, prompt: string, observe?: (report: InferenceReport) => void, purpose?: 'review'): Promise<string> {
    const { provider, model, effort } = route;
    if ((provider !== 'openai' && provider !== 'copilot' && provider !== 'claude') ||
        typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(model) ||
        typeof effort !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(effort) ||
        typeof prompt !== 'string') throw new TypeError('Invalid inference input');
    if (provider === 'claude' ? !claudePromptFits(prompt) : Buffer.byteLength(prompt, 'utf8') > promptCaps[provider]) {
      throw new Error('Inference prompt exceeds provider byte limit');
    }
    let workspace: string | undefined;
    let failure: string | null = null;
    let category: FailureCategory = 'provider-outage';
    let reported = false;
    const begun = performance.now();
    try {
      workspace = await seams.createWorkspace();
      const last = join(workspace, 'answer');
      let argv: string[];
      let options: CommandOptions;
      if (provider === 'claude') {
        const { argv: claudeArgv, cwd, input, env } = claudeInvocation(model, prompt, workspace, seams.sourceEnv());
        argv = claudeArgv;
        const definedEnv = Object.fromEntries(Object.entries(env)
          .filter((entry): entry is [string, string] => entry[1] !== undefined));
        options = commandOptions(cwd, definedEnv, input);
      } else {
        const home = join(workspace, 'home');
        const cache = join(workspace, 'cache');
        const temp = join(workspace, 'tmp');
        for (const directory of [home, cache, temp]) await seams.makeDirectory(directory);
        const env = providerEnvironment(provider, seams.sourceEnv(), home, cache, temp);
        options = commandOptions(workspace, env, prompt);
        if (provider === 'openai') {
          argv = ['codex', 'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral',
            '--skip-git-repo-check', '--sandbox', 'read-only', '--disable', 'shell_tool',
            '--disable', 'hooks', '--disable', 'plugins', '--disable', 'multi_agent_v2',
            '--enable', 'skip_host_skill_discovery', '-c', 'suppress_unstable_features_warning=true', '-c', 'approval_policy=never', '-c', 'web_search=disabled',
            '-c', `model_reasoning_effort=${effort}`, '--model', model, '--color', 'never', '--json',
            '--output-last-message', last, '-'];
        } else {
          argv = ['copilot', '--model', model, '--reasoning-effort', effort, '--silent', '--output-format', 'json',
            '--stream', 'off', '--no-color', '--no-auto-update', '--no-custom-instructions', '--no-bash-env',
            '--no-ask-user', '--disable-builtin-mcps', '--sync-session=off', '--available-tools=maxxing_no_tools',
            '--deny-tool=shell', '--deny-tool=read', '--deny-tool=write', '--deny-tool=url', '--deny-tool=memory',
            '--disallow-temp-dir', '--max-ai-credits', '30'];
        }
      }
      const started = performance.now();
      const result = await seams.command(argv, options);
      const latencyMs = Math.round(performance.now() - started);
      let usage: TokenUsage = { inputTokens: null, cachedInputTokens: null, outputTokens: null };
      const capture = (value: TokenUsage) => { usage = value; };
      failure = commandFailure(result);
      if (result.termination === 'hung' || result.termination === 'livelock' || result.termination === 'timeout') {
        category = result.termination;
      } else if (result.termination === 'signal' || result.signal !== null && result.termination === 'exit') {
        category = 'interrupted';
      } else {
        // A failed command is not a candidate. Successful but malformed
        // replies and output overflows do consume a candidate attempt.
        category = purpose === 'review' ? 'review-invalid' : 'patch-failed';
        if (result.termination === 'exit' && result.code !== 0) {
          category = providerFailure(result.stderr.toString() + '\n' + result.stdout.toString()) ?? 'provider-outage';
        } else if (provider === 'claude' && !failure) {
          let envelope;
          try { envelope = JSON.parse(result.stdout.toString()); } catch { /* invalid reply */ }
          if (envelope?.type === 'result' && envelope.is_error === true) {
            category = providerFailure(String(envelope.result)) ?? 'provider-outage';
            failure = 'provider reported an error';
          }
        }
      }
      requireReply(failure === null);
      const answer = provider === 'claude' ? parseClaudeReply(decoder.decode(result.stdout))
        : provider === 'openai' ? codexAnswer(result.stdout, await seams.readAnswer(last), model, capture)
        : copilotAnswer(result.stdout, model, capture);
      requireReply(answer !== null);
      if (provider === 'claude') usage = claudeUsage(decoder.decode(result.stdout));
      for (const name of credentialNames[provider]) {
        const credential = options.env?.[name];
        if (credential && answer.includes(credential)) failure = 'reply contained a credential';
        requireReply(failure === null);
      }
      reported = true;
      observe?.({ latencyMs, usage });
      return answer;
    } catch (error) {
      if (error instanceof UnexpectedTool) failure = error.message;
      if (!reported) {
        reported = true;
        // Failed calls still spent a call; usage was not reported.
        try {
          observe?.({ latencyMs: Math.round(performance.now() - begun),
            usage: { inputTokens: null, cachedInputTokens: null, outputTokens: null } });
        } catch { /* observers must not mask the inference failure */ }
      }
      throw new NativeInferenceError(`Native inference failed: ${provider} ${failure ?? 'invalid reply'}`, category);
    } finally {
      if (workspace !== undefined) {
        try {
          await seams.removeWorkspace(workspace);
        } catch {
          throw new Error('Native inference workspace cleanup failed');
        }
      }
    }
  };
}

export const runInference = inferenceWith({
  sourceEnv: () => process.env,
  createWorkspace: async () => mkdtemp(join(await realpath(tmpdir()), 'maxxing-inference-')),
  makeDirectory: path => mkdir(path, { mode: 0o700 }),
  removeWorkspace: path => rm(path, { recursive: true }),
  readAnswer,
  command: runCommand,
});

export async function validateInferenceFixture(): Promise<void> {
  const neutral = { PATH: '/trusted/bin', HOME: '/trusted/home', USER: 'fixture', LOGNAME: 'fixture',
    LANG: 'en_US.UTF-8', LC_ALL: 'C' };
  const parent = { ...neutral, XDG_CONFIG_HOME: '/ignored', TMPDIR: '/ignored', COPILOT_HOME: '/ignored',
    GITHUB_TOKEN: 'fake-github', GH_TOKEN: 'fake-gh', COPILOT_GITHUB_TOKEN: 'fake-copilot',
    OPENAI_API_KEY: 'fake-openai', CODEX_API_KEY: 'fake-codex', CODEX_HOME: '/trusted/codex', EXTRA: 'ignored' };
  const home = '/private/home';
  const cache = '/private/cache';
  const temp = '/private/tmp';
  assert.deepEqual(providerEnvironment('copilot', parent, home, cache, temp), {
    ...neutral, TMPDIR: temp, COPILOT_GITHUB_TOKEN: 'fake-copilot', COPILOT_HOME: home,
    COPILOT_CACHE_HOME: cache, COPILOT_PLUGIN_DIR_ONLY: 'true', COPILOT_DISABLE_LOGIN_SHELL_ENV: 'true',
  });
  assert.deepEqual(providerEnvironment('openai', parent, home, cache, temp), {
    ...neutral, TMPDIR: temp, OPENAI_API_KEY: 'fake-openai', CODEX_API_KEY: 'fake-codex', CODEX_HOME: '/trusted/codex',
  });
  assert.deepEqual(providerEnvironment('openai', { HOME: neutral.HOME }, home, cache, temp), {
    PATH: '/usr/bin:/bin', HOME: neutral.HOME, TMPDIR: temp,
  });
  assert.equal(providerEnvironment('copilot', {}, home, cache, temp).HOME, home);
  const jsonl = (log: unknown[]) => Buffer.from(log.map(event => JSON.stringify(event)).join('\n') + '\n');
  const model = 'fixture-model';
  const timestamp = '2026-01-01T00:00:00Z';
  const event = (type: string, data: RecordValue) => ({ type, data, id: type, timestamp, parentId: null });
  const message = { model, content: 'answer', phase: 'final', toolRequests: [], serverTools: { provider: 'fixture' },
    originatingMessageId: 'message', providerId: 'fixture', interactionId: 'interaction', reasoningOpaque: 'opaque',
    reasoningText: 'not an answer', reasoningBlocks: [{ type: 'text', text: 'not an answer' }] };
  const reasoning = event('assistant.reasoning', { model, content: 'not an answer', reasoningId: 'r', rte: false });
  const result = { type: 'result', timestamp, sessionId: 'fixture', exitCode: 0, usage: {} };
  const planning = [event('assistant.message', { ...message, phase: 'commentary', content: 'Reading source' }),
    event('assistant.message', { ...message, toolRequests: [{ name: 'view' }] }),
    event('tool.execution_complete', { content: 'not the plan' }), event('assistant.message', message)];
  assert.equal(workspacePlanAnswer(jsonl([...planning, result]), model), 'answer');
  assert.throws(() => workspacePlanAnswer(jsonl(planning), model));
  assert.throws(() => workspacePlanAnswer(jsonl([...planning, planning.at(-1), result]), model));
  assert.throws(() => workspacePlanAnswer(jsonl([...planning, { ...result, exitCode: 1 }]), model));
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
  const liveMessage = { ...message, phase: 'final_answer', reasoningBlocks: { type: 'reasoning', text: 'not an answer' } };
  const usageIndex = log.length - 3;
  const inventory = { tools: [], tool_count: 0, tool_tokens: 0, tools_truncated: 0, advisor_tool: false,
    'system:tool_efficiency': '012345abcdef', 'system:tool_instructions': '123456abcdef',
    'system:tool_intro': '234567abcdef', 'tools.order': '345678abcdef',
    githubMcpUserOverride: '456789abcdef', toolInstructions: '567890ABCDEF' };
  const usageData = (fields: RecordValue) => ({ promptCacheBreakState: { previous: [fields] } });
  const live = log.with(12, event('assistant.message', liveMessage))
    .with(usageIndex, event('session.usage_checkpoint', usageData(inventory)));
  assert.equal(copilotAnswer(jsonl(live), model), 'answer');
  const startup = [
    event('session.indexed_search', { kind: 'lexical', state: 'starting' }),
    event('session.indexed_search', { kind: 'lexical', outcome: 'ready', forcedByEnv: false, warmStart: true,
      startupDurationMs: 12, fileCount: 3, eligible: true }),
    event('session.extensions_loaded', { extensions: [] }),
    event('session.skills_loaded', { skills: [{ commandName: 'example', path: '/fixture/example/SKILL.md' }],
      warnings: [], errors: [] }),
    event('session.custom_agents_updated', { agents: [], warnings: ['ignored entry'], errors: [] }),
  ];
  const streaming = [
    event('assistant.reasoning_delta', { reasoningId: 'r', deltaContent: 'not an answer' }),
    event('assistant.reasoning', { reasoningId: 'r', content: 'not an answer' }),
    event('assistant.message_start', { messageId: 'm', phase: 'final_answer' }),
    event('assistant.message_delta', { messageId: 'm', deltaContent: 'not the complete answer' }),
  ];
  const liveStream = [log[0], ...startup, ...streaming,
    event('assistant.message', { ...liveMessage, outputTokens: 2, requestId: 'request' }),
    event('session.usage_checkpoint', { promptCacheBreakState: {
      prefixes: [{ ...inventory, models: [{ model, pendingRewriteSources: ['user'] }] }],
      models: [model], pendingRewriteSources: [],
    } }), result];
  assert.equal(copilotAnswer(jsonl(liveStream), model), 'answer');
  for (const unsafe of [
    event('session.extensions_loaded', { extensions: [{ name: 'extension' }] }),
    event('session.skills_loaded', { skills: [], warnings: [], errors: ['load failed'] }),
    event('session.skills_loaded', { skills: [{ commandName: 'example', path: '/fixture', resolvedModel: 'wrong' }], warnings: [], errors: [] }),
    event('session.skills_loaded', { skills: [{ commandName: { tool: 'shell' } }], warnings: [], errors: [] }),
    event('session.custom_agents_updated', { agents: ['agent'], warnings: [], errors: [] }),
    event('session.custom_agents_updated', { agents: [], warnings: [], errors: ['load failed'] }),
    event('assistant.message_delta', { messageId: 'm', deltaContent: 'answer', toolRequests: [] }),
    event('assistant.reasoning', { model: 'wrong', content: 'reasoning' }),
  ]) {
    assert.throws(() => copilotAnswer(jsonl([log[0], unsafe, ...liveStream.slice(1)]), model), /Invalid inference reply/, String(unsafe.type));
  }
  for (const fields of [{ outputTokens: -1 }, { outputTokens: 1.5 }, { outputTokens: Number.MAX_SAFE_INTEGER + 1 }, { requestId: {} }]) {
    assert.throws(() => copilotAnswer(jsonl(log.with(12, event('assistant.message', { ...message, ...fields }))), model), /Invalid inference reply/);
  }
  for (const fields of [{ tools: ['shell'] }, { tool_count: 1 }, { tool_tokens: 1 },
    { tools_truncated: 1 }, { advisor_tool: true }, { tool_other: 0 }, { registeredTools: ['shell'] },
    ...['345678abcdeg', '345678abcde', '345678abcdef\n', {}, ['345678abcdef']].map(value => ({ 'tools.order': value }))]) {
    const unsafe = event('session.usage_checkpoint', usageData({ ...inventory, ...fields }));
    assert.throws(() => copilotAnswer(jsonl(live.with(usageIndex, unsafe)), model), /Invalid inference reply/);
  }
  for (const [key, value] of Object.entries(inventory)) {
    const misplaced = event('session.info', usageData({ [key]: value }));
    assert.throws(() => copilotAnswer(jsonl(live.with(usageIndex, misplaced)), model), /Invalid inference reply/);
  }
  for (const reasoningBlocks of [{ type: 'tool_call' }, [{ error: 'failed' }],
    { details: [{ registeredTools: ['shell'] }] },
    ...['functionCall', 'function_call', 'function.call', 'function-call'].map(type => ({ details: [{ type }] }))]) {
    const unsafe = event('assistant.message', { ...liveMessage, reasoningBlocks });
    assert.throws(() => copilotAnswer(jsonl(live.with(12, unsafe)), model), /Invalid inference reply/);
  }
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

  const firstChunk = { chunkIndex: 0, chunkCount: 2 };
  const lastChunk = { chunkIndex: 1, chunkCount: 2 };
  const providerTools = { serverTools: { provider: ' fixture ' } };
  const chunkAnswer = (first: RecordValue, last: RecordValue) => {
    const reply = jsonl(log.with(11, event('assistant.message', { model, content: '', toolRequests: [], ...first }))
      .with(12, event('assistant.message', { ...liveMessage, ...last })));
    return copilotAnswer(Buffer.from(reply.toString().replace(/("chunk(?:Index|Count)":)"raw:([-+.0-9eE]+)"/g, '$1$2')), model);
  };
  for (const tools of [providerTools, {}, { serverTools: [] }, { serverTools: { provider: '\u0085' } }]) {
    assert.equal(chunkAnswer({ ...firstChunk, ...tools }, lastChunk), liveMessage.content);
  }
  assert.equal(chunkAnswer(providerTools, {}), liveMessage.content);
  assert.equal(chunkAnswer({ ...providerTools, chunkIndex: 'raw:-0.0', chunkCount: 'raw:9007199254740991.0' },
    { chunkIndex: 'raw:90071992547409900e-1', chunkCount: Number.MAX_SAFE_INTEGER }), liveMessage.content);
  for (const invalid of [
    { chunkIndex: 1 }, { chunkCount: 2 },
    { chunkIndex: -1, chunkCount: 2 },
    { chunkIndex: 'raw:1.00000000000000001', chunkCount: 2 },
    { chunkIndex: 'raw:1e-400', chunkCount: 2 },
    { chunkIndex: '1', chunkCount: 2 },
    { chunkIndex: 1, chunkCount: null },
    { chunkIndex: 1, chunkCount: 9007199254740992 },
    { chunkIndex: 2, chunkCount: 2 },
    { chunkIndex: 3, chunkCount: 2 },
  ]) {
    assert.throws(() => chunkAnswer({ ...invalid, ...providerTools }, lastChunk), /Invalid inference reply/);
    assert.throws(() => chunkAnswer({ ...firstChunk, ...providerTools }, invalid), /Invalid inference reply/);
  }
  for (const serverTools of [
    { provider: 'fixture', extra: true }, { provider: ' \ufeff\t' }, { provider: 1 },
    {}, ['fixture'], 'fixture', null,
  ]) {
    assert.throws(() => chunkAnswer({ ...firstChunk, serverTools }, lastChunk), /Invalid inference reply/);
  }

  const codex = [{ type: 'thread.started', thread_id: 'fixture' }, { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'reasoning', id: 'r', text: 'not an answer' } },
    { type: 'item.completed', item: { type: 'agent_message', id: 'a', text: 'answer' } },
    { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }];
  assert.equal(codexAnswer(jsonl(codex), Buffer.from('answer'), model), 'answer');
  assert.throws(() => codexAnswer(jsonl(codex), Buffer.from('answer\n'), model), /Invalid inference reply/);
  assert.throws(() => codexAnswer(jsonl(codex.with(2,
    { type: 'item.completed', item: { type: 'command_execution', id: 'r', text: 'unsafe' } })),
  Buffer.from('answer'), model), /Invalid inference reply/);
  const notice = { type: 'item.completed', item: { type: 'agent_message', id: 'c', text: 'progress only', phase: 'commentary' } };
  const terminal = { type: 'item.completed', item: { type: 'agent_message', id: 'a', text: 'answer', phase: 'final_answer' } };
  const withNote = [codex[0], codex[1], notice, codex[2], terminal, codex[4]];
  assert.equal(codexAnswer(jsonl(withNote), Buffer.from('answer'), model), 'answer');
  for (const tool of ['update_plan', 'private-tool']) {
    const call = { type: 'item.completed', item: { type: 'tool_call', id: 't', tool } };
    assert.throws(() => codexAnswer(jsonl(withNote.with(3, call)), Buffer.from('answer'), model),
      { message: tool === 'update_plan' ? 'unexpected planning tool' : 'unexpected tool call' });
  }
  for (const invalid of [withNote.with(4, notice), withNote.with(4, codex[3]),
    withNote.with(2, terminal), withNote.with(2, { ...notice, item: { ...notice.item, id: 'a' } }),
    withNote.with(2, { ...notice, item: { ...notice.item, type: 'command_execution' } })]) {
    assert.throws(() => codexAnswer(jsonl(invalid), Buffer.from('answer'), model));
  }

  const reconnect = (n: number) => ({ type: 'error', message: 'Reconnecting... ' + n + '/5 (stream disconnected before completion: closed)' });
  const fallback = { type: 'item.completed', item: { type: 'error', id: 'w', severity: 'warning',
    message: 'Falling back from WebSockets to HTTPS transport. stream disconnected before completion: closed' } };
  const complete = { type: 'turn.completed', usage: { input_tokens: 3, cached_input_tokens: 1, cache_write_input_tokens: 1, output_tokens: 2 } };
  const recovered = [codex[0], codex[1], ...[2, 3, 4, 5].map(reconnect), fallback, terminal, complete];
  assert.equal(codexAnswer(jsonl(recovered), Buffer.from('answer'), model), 'answer');
  assert.equal(codexAnswer(jsonl([codex[0], codex[1], terminal, complete]), Buffer.from('answer'), model), 'answer');
  for (const invalid of [recovered.with(2, reconnect(3)), recovered.with(4, reconnect(3)),
    recovered.with(2, { type: 'error', message: 'other failure' }),
    recovered.with(6, { ...fallback, item: { ...fallback.item, severity: 'error' } }),
    recovered.with(6, { ...fallback, item: { ...fallback.item, id: 'a' } }),
    recovered.with(8, { ...complete, usage: { ...complete.usage, cache_write_input_tokens: -1 } }),
    [codex[0], codex[1], notice, reconnect(1), terminal, complete]]) {
    assert.throws(() => codexAnswer(jsonl(invalid), Buffer.from('answer'), model));
  }
  assert.throws(() => codexAnswer(jsonl(recovered), Buffer.from('changed'), model));
  await validateClaudeFixture();
  await validateInferenceFailures();
}

async function validateInferenceFailures(): Promise<void> {
  const prompt = 'fixture-prompt-sentinel';
  const stdout = 'fixture-stdout-sentinel';
  const stderr = 'fixture-stderr-sentinel';
  const env = 'fixture-environment-sentinel';
  const credential = 'fixture-credential-sentinel';
  const reply = (result: string) => Buffer.from(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }));
  const success: CommandResult = { termination: 'exit', code: 0, signal: null,
    stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) };
  const cases: [Route['provider'], Partial<CommandResult>, string, boolean?][] = [
    ['copilot', { termination: 'timeout', code: null, signal: 'SIGKILL' }, 'timed out after 600 seconds'],
    ['openai', { code: 37 }, 'exited with status 37'],
    ['claude', { code: null, signal: 'SIGTERM' }, 'killed by signal SIGTERM'],
    ['copilot', { termination: 'output-limit', code: null, signal: 'SIGKILL' }, 'output over the byte limit'],
    ['copilot', {}, 'invalid reply'],
    ['claude', { stdout: reply(`${stdout} ${credential}`) }, 'reply contained a credential'],
    ['claude', { stdout: reply(stdout) }, 'Native inference workspace cleanup failed', true],
  ];
  for (const [provider, result, reason, cleanupFails] of cases) {
    const key = credentialNames[provider][0];
    const calls: CommandOptions[] = [];
    const infer = inferenceWith({
      sourceEnv: () => ({ HOME: env, [key]: credential }),
      createWorkspace: async () => '/fixture/work',
      makeDirectory: async () => {},
      removeWorkspace: async () => { if (cleanupFails) throw new Error(env); },
      readAnswer: async () => assert.fail('Unexpected answer file'),
      command: async (_argv, options) => {
        calls.push(options);
        return { ...success, ...result };
      },
    });
    const expected = cleanupFails ? reason : `Native inference failed: ${provider} ${reason}`;
    await assert.rejects(infer({ provider, model: 'fixture-model', effort: 'low' }, prompt), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, expected);
      for (const sentinel of [prompt, stdout, stderr, env, credential]) assert.ok(!error.message.includes(sentinel));
      return true;
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].timeoutMs, 600000);
    assert.deepEqual(calls[0].stdin, Buffer.from(prompt));
    assert.equal(calls[0].env?.HOME, env);
    assert.equal(calls[0].env?.[key], credential);
  }
}

async function validateClaudeFixture(): Promise<void> {
  const route: Route = { provider: 'claude', model: 'claude-fixture', effort: 'fixture_effort' };
  const argv = ['claude', '-p', '--output-format', 'json', '--model', 'claude-fixture', '--tools', '',
    '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands'];
  const env = { PATH: '/fixture/bin', HOME: '/fixture/home', TMPDIR: '/fixture/tmp', USER: 'fixture-user',
    LOGNAME: 'fixture-login', LANG: 'en_US.UTF-8', LC_ALL: 'C',
    ANTHROPIC_API_KEY: 'fake-anthropic-key', CLAUDE_CODE_OAUTH_TOKEN: 'fake-claude-oauth' };
  const parent = Object.freeze({ ...env, OPENAI_API_KEY: 'fake-openai', CODEX_API_KEY: 'fake-codex',
    COPILOT_GITHUB_TOKEN: 'fake-copilot', GH_TOKEN: 'fake-gh', EXTRA: 'ignored' });
  const prompt = ' \u00e9 prompt\n';
  const limits = { timeoutMs: 600000, maxOutputBytes: 1048576 };
  assert.deepEqual(claudeInvocation(route.model, prompt, '/fixture/direct', parent), {
    argv, cwd: '/fixture/direct', input: prompt, env, ...limits,
  });
  const emptyEnv = claudeInvocation(route.model, prompt, '/fixture/direct', {}).env;
  const absentPath: typeof emptyEnv.PATH = undefined;
  assert.equal(emptyEnv.PATH, absentPath);
  assert.deepEqual(emptyEnv, {});

  const reply = { type: 'result', subtype: 'success', is_error: false, result: ' \u00e9 answer\n', extra: 1 };
  let stdout = JSON.stringify(reply), code = 0;
  let sourceEnv: Readonly<NodeJS.ProcessEnv> = parent;
  let created = 0;
  const removed: string[] = [];
  const calls: CommandArgs[] = [];
  const infer = inferenceWith({
    sourceEnv: () => sourceEnv,
    createWorkspace: async () => `/fixture/work-${++created}`,
    makeDirectory: async () => assert.fail('Unexpected mkdir for Claude'),
    removeWorkspace: async path => { removed.push(path); },
    readAnswer: async () => assert.fail('Unexpected answer file for Claude'),
    command: async (...args) => {
      calls.push(args);
      return { termination: 'exit', code, signal: null, stdout: Buffer.from(stdout, 'utf8'), stderr: Buffer.alloc(0) };
    },
  });
  const atLimit = '\u00e9'.repeat(36000);
  const overLimit = atLimit + 'x';
  assert.equal(claudePromptFits(atLimit), true);
  assert.equal(claudePromptFits(overLimit), false);
  assert.equal(parseClaudeReply(stdout), reply.result);
  assert.equal(await infer(route, prompt), reply.result);
  sourceEnv = { PATH: undefined, HOME: '', EXTRA: 'ignored' };
  stdout = JSON.stringify({ ...reply, result: '' });
  assert.equal(parseClaudeReply(stdout), '');
  assert.equal(await infer(route, atLimit), '');
  assert.deepEqual(calls, [
    [argv, { cwd: '/fixture/work-1', env, stdin: Buffer.from(prompt, 'utf8'), ...limits, silenceTimeoutMs: 180_000 }],
    [argv, { cwd: '/fixture/work-2', env: { HOME: '' }, stdin: Buffer.from(atLimit, 'utf8'), ...limits, silenceTimeoutMs: 180_000 }],
  ]);
  for (const invalid of [{ model: '--model' }, { model: 'two words' }, { effort: '--high' }, { effort: 'a/b' }]) {
    await assert.rejects(infer({ ...route, ...invalid }, prompt), { name: 'TypeError', message: 'Invalid inference input' });
  }
  await assert.rejects(infer(route, overLimit), /Inference prompt exceeds provider byte limit/);
  assert.equal(created, 2);
  assert.equal(calls.length, 2);

  const invalidReplies = ['{', `${JSON.stringify(reply)}\n${JSON.stringify(reply)}`, 'null', '[]', '"result"', 'false', '1',
    ...[{ result: undefined }, { result: 1 }, { type: undefined }, { type: 'message' },
      { subtype: undefined }, { subtype: 'error' }, { is_error: undefined }, { is_error: 'false' }]
      .map(fields => JSON.stringify({ ...reply, ...fields }))];
  for (stdout of invalidReplies) {
    assert.equal(parseClaudeReply(stdout), null, stdout);
    await assert.rejects(infer(route, prompt), { message: 'Native inference failed: claude invalid reply', category: 'patch-failed' });
    await assert.rejects(infer(route, prompt, undefined, 'review'), { category: 'review-invalid' });
  }
  sourceEnv = parent;
  for (const credential of [env.ANTHROPIC_API_KEY, env.CLAUDE_CODE_OAUTH_TOKEN]) {
    const result = `Answer contains ${credential}.`;
    stdout = JSON.stringify({ ...reply, result });
    assert.equal(parseClaudeReply(stdout), result);
    await assert.rejects(infer(route, prompt), { message: 'Native inference failed: claude reply contained a credential' });
  }
  assert.equal(calls.length, 4 + 2 * invalidReplies.length);
  stdout = JSON.stringify({ ...reply, is_error: true, result: 'API error 429' });
  await assert.rejects(infer(route, prompt), { category: 'rate-limit' });
  code = 1;
  await assert.rejects(infer(route, prompt, undefined, 'review'), { category: 'rate-limit' });
  stdout = 'expired credentials';
  await assert.rejects(infer(route, prompt), { category: 'provider-outage' });
  code = 0;

  assert.deepEqual(removed, calls.map(([, options]) => options.cwd));
}
