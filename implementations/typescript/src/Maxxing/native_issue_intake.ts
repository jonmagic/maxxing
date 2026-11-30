import { createHash } from 'node:crypto';
import { parseJson } from './native_contracts.ts';
import { parseTargetSettings, type TargetSettings } from './native_target.ts';
import { parseTargetGoal } from './native_target_manifest.ts';
import { readTargetDocument } from './native_target_queue.ts';

const label = 'maxxing-goal';
const apiLimit = 512 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

function demand(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function locate(repository: string, issue: string) {
  demand(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/.exec(repository)?.[0] === repository &&
    !/\/\.{1,2}$/.test(repository), 'Expected a GitHub repository as OWNER/REPO');
  demand(/^[1-9]\d{0,14}$/.exec(issue)?.[0] === issue, 'Expected a positive GitHub issue number');
  return {
    api: `https://api.github.com/repos/${repository}/issues/${issue}`,
    url: `https://github.com/${repository}/issues/${issue}`,
    number: Number(issue),
  };
}

export function draftIssueProposal(repository: string, issue: string, raw: Buffer, settings: TargetSettings, paths: readonly string[]) {
  const source = locate(repository, issue);
  demand(raw.length <= apiLimit, 'GitHub issue response exceeds its byte limit');
  const value = parseJson(decoder.decode(raw));
  demand(value && typeof value === 'object' && !Array.isArray(value), 'Invalid GitHub issue response');
  const { number, html_url: url, state, title, body, labels } = value as Record<string, unknown>;
  demand(number === source.number && typeof url === 'string' && url.toLowerCase() === source.url.toLowerCase() &&
    !Object.hasOwn(value, 'pull_request') && state === 'open', 'Expected the requested open GitHub issue, not a pull request');
  demand(Array.isArray(labels) && labels.some(item => item && typeof item === 'object' && item.name === label),
    `GitHub issue must have the ${label} label`);
  demand(typeof title === 'string' && typeof body === 'string' && !/[\u0000\uFEFF]/.test(title + body),
    'GitHub issue must have a title and body without control markers');
  const repoKey = createHash('sha256').update(repository.toLowerCase()).digest('hex').slice(0, 12);
  const goal = parseTargetGoal({
    id: `github-issue-${repoKey}-${source.number}`, ambitionId: 'github-intake',
    title, body, editableFiles: [...paths], contextFiles: [],
    checks: settings.checks.map(args => ({ args, expectedOutput: '' })),
  }, settings);
  return { kind: 'goal-proposal', status: 'needs-human', source: url, goal };
}

export async function intakeIssue(repository: string, issue: string, settingsPath: string, paths: readonly string[]) {
  const source = locate(repository, issue);
  const settings = parseTargetSettings(readTargetDocument(settingsPath));
  const token = process.env.MAXXING_SYNC_GITHUB_TOKEN;
  const response = await fetch(source.api, {
    redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: {
      Accept: 'application/vnd.github+json', 'User-Agent': 'maxxing',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    throw new Error(`GitHub issue read failed (${response.status})`);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      demand((bytes += value.byteLength) <= apiLimit, 'GitHub issue response exceeds its byte limit');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return draftIssueProposal(repository, issue, Buffer.concat(chunks, bytes), settings, paths);
}
