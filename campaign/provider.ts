import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CampaignExit, exitStatus, isRecord, maxBuffer, splitLines } from './lane.ts';
import type { Lane } from './lane.ts';

export function askCopilot(lane: Lane, prompt: string, label: string): string | null {
  const { cfg, status } = lane;
  if (status.calls >= cfg.maxCalls) throw new CampaignExit(`call budget of ${cfg.maxCalls} exhausted`);
  status.calls += 1;
  lane.save();

  const work = mkdtempSync(join(tmpdir(), 'maxxing-drive-'));
  try {
    for (const name of ['home', 'cache', 'tmp']) mkdirSync(join(work, name), { mode: 0o700 });
    const env: NodeJS.ProcessEnv = {
      TMPDIR: join(work, 'tmp'),
      COPILOT_HOME: join(work, 'home'),
      COPILOT_CACHE_HOME: join(work, 'cache'),
      COPILOT_PLUGIN_DIR_ONLY: 'true',
      COPILOT_DISABLE_LOGIN_SHELL_ENV: 'true',
    };
    for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG']) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    const args = [
      '--model', cfg.builder.model, '--reasoning-effort', cfg.builder.effort, '--silent',
      '--output-format', 'json', '--stream', 'off', '--no-color', '--no-auto-update', '--no-custom-instructions',
      '--no-bash-env', '--no-ask-user', '--disable-builtin-mcps', '--sync-session=off',
      '--available-tools=maxxing_no_tools', '--deny-tool=shell', '--deny-tool=read', '--deny-tool=write',
      '--deny-tool=url', '--deny-tool=memory', '--disallow-temp-dir', '--max-ai-credits', '30',
    ];
    const started = Date.now();
    const result = spawnSync(cfg.copilot, args, {
      cwd: work, env, input: prompt, encoding: 'utf8', timeout: 900_000, killSignal: 'SIGKILL', maxBuffer,
    });
    if ('code' in (result.error ?? {}) && (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
      lane.log(`  ${label}: provider timed out`);
      return null;
    }
    const code = exitStatus(result);
    let answer: string | null = null;
    for (const line of splitLines(result.stdout)) {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        continue;
      }
      if (!isRecord(event) || event.type !== 'assistant.message' || !isRecord(event.data)) continue;
      const { content, phase = 'final' } = event.data;
      if (typeof content === 'string' && content && (phase === 'final' || phase === 'final_answer')) answer = content;
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(0);
    lane.log(`  ${label}: ${Buffer.byteLength(prompt)} prompt bytes, ${Buffer.byteLength(answer ?? '')} answer bytes, ${seconds}s, exit ${code}`);
    return code === 0 ? answer : null;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// One tool-free Claude call for a goal the Copilot builder could not finish. Returns null on any
// failure, including an exhausted subscription, so the caller falls back to Copilot.
export function askClaude(lane: Lane, prompt: string, label: string): string | null {
  const settings = lane.cfg.escalate;
  if (!settings) return null;
  const work = mkdtempSync(join(tmpdir(), 'maxxing-escalate-'));
  try {
    const started = Date.now();
    const result = spawnSync(settings.claude, ['-p', '--output-format', 'json', '--model', settings.model, '--tools', '',
      '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands'], {
      cwd: work, input: prompt, encoding: 'utf8', timeout: 900_000, killSignal: 'SIGKILL', maxBuffer,
    });
    let answer: string | null = null;
    try {
      const reply: unknown = JSON.parse(result.stdout);
      if (isRecord(reply) && reply.is_error !== true && typeof reply.result === 'string' && reply.result) answer = reply.result;
    } catch {
      answer = null;
    }
    lane.status.escalations = (lane.status.escalations ?? 0) + 1;
    lane.save();
    const seconds = ((Date.now() - started) / 1000).toFixed(0);
    lane.log(`  ${label}: escalated to ${settings.model}, ${Buffer.byteLength(prompt)} prompt bytes, ${Buffer.byteLength(answer ?? '')} answer bytes, ${seconds}s, exit ${result.status}`);
    return result.status === 0 ? answer : null;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
