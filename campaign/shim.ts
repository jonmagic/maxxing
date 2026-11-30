import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CampaignExit, isRecord, maxBuffer, readJson } from './lane.ts';

type Settings = { copilot: string; builder: string; reviewer: string };
type Proposal = { edits: { path: string; old: string | null; new: string | null }[] };
type Recording = { contract: unknown; proposal: Proposal };

function promptFiles(value: unknown): Map<string, unknown> {
  if (isRecord(value)) return new Map(Object.entries(value));
  if (!Array.isArray(value)) throw new TypeError('Expected prompt files');
  const files = new Map<string, unknown>();
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') {
      throw new TypeError('Expected a path and content in prompt files');
    }
    files.set(pair[0], pair[1]);
  }
  return files;
}

function main(args: string[]): number {
  if (args[0] === '--ping') {
    console.log('ok');
    return 0;
  }
  const directory = process.env.MAXXING_SHIM_DIR;
  if (!directory) throw new CampaignExit('MAXXING_SHIM_DIR is not set');
  const settings = readJson(resolve(directory, 'settings.json')) as Settings;
  const index = args.indexOf('--model');
  const model = index < 0 ? undefined : args[index + 1];
  if (model === settings.reviewer) {
    const result = spawnSync(settings.copilot, args, { stdio: 'inherit', maxBuffer });
    if (result.error) throw result.error;
    return result.status ?? 1;
  }
  if (model === undefined || model !== settings.builder) throw new CampaignExit('Unexpected model for recorded builder');

  const input = readFileSync(0, 'utf8');
  const newline = input.indexOf('\n');
  const prefix = newline < 0 ? input : input.slice(0, newline);
  const prompt: unknown = JSON.parse(newline < 0 ? '' : input.slice(newline + 1));
  if (!isRecord(prompt) || typeof prompt.goal !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?![\s\S])/.test(prompt.goal)) {
    throw new CampaignExit('Unexpected goal identifier');
  }
  const record = readJson(resolve(directory, 'records', `${prompt.goal}.json`)) as Recording;
  if (!prefix.startsWith('Return only JSON') || typeof prompt.contract !== 'string') {
    throw new CampaignExit('Recorded builder contract does not match');
  }
  const contract: unknown = JSON.parse(prompt.contract);
  if (!isDeepStrictEqual(contract, record.contract)) throw new CampaignExit('Recorded builder contract does not match');
  const files = promptFiles(prompt.files);
  for (const change of record.proposal.edits) {
    const old = files.has(change.path) ? files.get(change.path) : null;
    if (old !== change.old) throw new CampaignExit('Recorded builder source does not match');
  }

  const timestamp = new Date().toISOString();
  const event = (name: string, data: unknown) =>
    console.log(JSON.stringify({ type: name, data, id: name, timestamp, parentId: null }));
  event('session.start', { selectedModel: model });
  event('assistant.message', { model, content: JSON.stringify(record.proposal), phase: 'final_answer', toolRequests: [] });
  console.log(JSON.stringify({ type: 'result', timestamp, sessionId: 'recorded-proposal', exitCode: 0, usage: {} }));
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof CampaignExit)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
