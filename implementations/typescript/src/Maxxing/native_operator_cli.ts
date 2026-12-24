import { lstatSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { stringifyContractJson } from './native_contracts.ts';
import { singleRootJson } from './native_command.ts';
import {
  buildTelemetry, ensurePrivateDirectory, hasCode, isCommitId, isGoalId, isRecord, isToken, readEvents, readJsonFile, readTextFile,
  repoPathProblem, requireDirectory, writeJsonAtomic, type EventRecord, type Telemetry,
} from './native_operator_state.ts';

export function formatTelemetry(telemetry: Telemetry): string {
  const { attempts, outcomes, signatures, phases } = telemetry;
  const lines = [
    `Attempts: ${attempts.total} (first-try ${attempts.firstTry}, rework ${attempts.rework}, rework rate ${(attempts.reworkRate * 100).toFixed(1)}%)`,
    `Outcomes: first-try ok ${outcomes.firstTrySucceeded}, rework ok ${outcomes.reworkSucceeded}, first-try failed ${outcomes.firstTryFailed}, rework failed ${outcomes.reworkFailed}, landed ${outcomes.landed}`,
    'Top failure/review signatures:',
    ...(signatures.length === 0 ? ['  none'] : signatures.slice(0, 10).map(item => `  ${item.count}x (${item.goals} goals) ${item.signature}`)),
    'Phase durations (ms):',
    ...(phases.length === 0 ? ['  none'] : phases.map(item => `  ${item.phase}: n=${item.count} avg=${item.averageMs} max=${item.maxMs} total=${item.totalMs}`)),
  ];
  return lines.join('\n');
}

export function formatEventLine(event: EventRecord): string {
  const clean = (value: string): string => value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\uFEFF]+/g, ' ').trim();
  const reason = 'reason' in event ? event.reason : undefined;
  const details = [event.summary, reason, event.commit]
    .filter(part => typeof part === 'string')
    .map(clean)
    .filter(part => part !== '');
  const goalId = clean(event.goalId ?? '');
  return [clean(event.ts), clean(event.kind), goalId || '-', details.join(' ')].join('  ').trimEnd();
}

const experimentDirectory = 'experiments';
const maxEvidenceRefs = 8;
const experimentResults = ['supported', 'rejected', 'inconclusive'] as const;
const unusableEvidenceRoots = new Set(['retry-requests', 'dismissed', 'proposals.json', experimentDirectory]);
const replayAnalysisRecords = new Set(['attempt-history.json', 'failures.json']);

function boundedText(label: string, value: string | undefined, maxBytes: number, minChars = 1): string {
  if (value === undefined || value.trim() === '') throw new Error(`${label} is required`);
  const text = value.trim();
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\uFEFF]/.test(text)) throw new Error(`${label} contains control characters`);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
  if ([...text].length < minChars) throw new Error(`${label} must be at least ${minChars} characters`);
  return text;
}

function experimentId(label: string, value: string | undefined): string {
  if (!isGoalId(value)) throw new Error(`Invalid ${label} ${JSON.stringify(value)}`);
  return value;
}

// Resolves a record under the state directory without following symlinks.
function readStateRecord(stateDir: string, path: string, label: string): string {
  const problem = repoPathProblem(path);
  if (problem || path.endsWith('/')) throw new Error(`Invalid ${label} record path ${JSON.stringify(path)}: ${problem ?? 'must name a file'}`);
  const segments = path.split('/');
  if (unusableEvidenceRoots.has(segments[0])) throw new Error(`${label} must not reference ${segments[0]}`);
  let current = stateDir;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) throw new Error(`${label} does not resolve: ${path}`);
    if (info.isSymbolicLink()) throw new Error(`${label} must not traverse a symlink: ${path}`);
    if (index < segments.length - 1 ? !info.isDirectory() : !info.isFile()) throw new Error(`${label} does not resolve to a regular record: ${path}`);
  }
  const text = readTextFile(current);
  if (text === undefined) throw new Error(`${label} does not resolve: ${path}`);
  return text;
}

function checkEvidenceRef(stateDir: string, ref: string, label: string): string {
  const text = boundedText(label, ref, 300);
  const split = text.indexOf(':');
  const kind = split < 0 ? '' : text.slice(0, split);
  const value = split < 0 ? '' : text.slice(split + 1);
  if (kind === 'record') readStateRecord(stateDir, value, label);
  else if (kind === 'attempt') {
    if (!isToken(value) || !readEvents(stateDir).some(event => event.attemptId === value)) throw new Error(`${label} does not resolve: ${text}`);
  } else if (kind === 'commit') {
    if (!isCommitId(value) || !readEvents(stateDir).some(event => event.commit === value)) throw new Error(`${label} does not resolve: ${text}`);
  } else throw new Error(`${label} must be record:PATH, attempt:ID or commit:SHA`);
  return text;
}

function checkComparison(stateDir: string, ref: string, replay: boolean): string {
  const text = boundedText('--comparison', ref, 300);
  if (!text.startsWith('record:')) throw new Error('--comparison must be a completed comparison record (record:comparisons/NAME.json)');
  const path = text.slice('record:'.length);
  if (replay && replayAnalysisRecords.has(path)) {
    readStateRecord(stateDir, path, '--comparison');
    return text;
  }
  if (!/^comparisons\/[^/]+\.json$/.test(path)) throw new Error('--comparison must be a completed comparison record (record:comparisons/NAME.json)');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readStateRecord(stateDir, path, '--comparison'));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('--comparison record is not valid JSON', { cause: error });
    throw error;
  }
  if (!isRecord(parsed) || parsed.completed !== true) throw new Error('--comparison record must declare completed: true');
  return text;
}

function experimentSubdirectory(stateDir: string, name: string): string {
  const root = join(stateDir, experimentDirectory);
  ensurePrivateDirectory(root);
  const directory = join(root, name);
  ensurePrivateDirectory(directory);
  return directory;
}

function readExperimentRecord(path: string): Record<string, unknown> | undefined {
  const parsed = readJsonFile(path);
  if (parsed === undefined) return undefined;
  if (!isRecord(parsed)) throw new Error(`Malformed experiment record ${basename(path)}`);
  return parsed;
}

function withoutTimestamps(record: Record<string, unknown>): string {
  const { registeredAt, completedAt, ...rest } = record;
  void registeredAt;
  void completedAt;
  return JSON.stringify(rest);
}

// Writes exclusively; an exact replay (ignoring timestamps) returns the stored record, anything else conflicts.
function storeExperimentRecord(path: string, record: Record<string, unknown>, what: string): Record<string, unknown> {
  const existing = readExperimentRecord(path);
  if (existing) {
    if (withoutTimestamps(existing) !== withoutTimestamps(record)) throw new Error(`Conflicting ${what} ${String(record.id ?? record.experimentId)}: a different record already exists`);
    return existing;
  }
  try {
    writeJsonAtomic(path, record, true);
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
    return storeExperimentRecord(path, record, what);
  }
  return record;
}

export function registerHypothesis(stateDir: string, input: Readonly<{ id: string | undefined; claim?: string; baseline?: string; comparison?: string; rule?: string; replayStudy?: string }>, now: () => Date = () => new Date()): Record<string, unknown> {
  requireDirectory(stateDir);
  const id = experimentId('hypothesis id', input.id);
  if (input.replayStudy !== undefined && input.replayStudy !== 'retry-analysis') throw new Error('--replay-study must be retry-analysis');
  const claim = boundedText('--claim', input.claim, 500, 12);
  const rule = boundedText('--rule', input.rule, 500, 8);
  if (claim.toLowerCase() === rule.toLowerCase()) throw new Error('--rule must differ from the claim so the claim can be falsified');
  const record = {
    version: 1,
    kind: 'hypothesis',
    id,
    claim,
    baseline: boundedText('--baseline', input.baseline, 500),
    plannedComparison: boundedText('--comparison', input.comparison, 500),
    outcomeRule: rule,
    study: input.replayStudy === undefined ? 'prospective' : 'retry-analysis-replay',
    registeredAt: now().toISOString(),
  };
  const directory = experimentSubdirectory(stateDir, 'hypotheses');
  return storeExperimentRecord(join(directory, `${id}.json`), record, 'hypothesis');
}

export function finalizeExperiment(stateDir: string, input: Readonly<{ id: string | undefined; experiment?: string; observation?: string; result?: string; decision?: string; comparison?: string; evidence?: readonly string[]; verification?: string; verifier?: string }>, now: () => Date = () => new Date()): Record<string, unknown> {
  requireDirectory(stateDir);
  const id = experimentId('hypothesis id', input.id);
  const experiment = experimentId('experiment id', input.experiment);
  const hypothesis = readExperimentRecord(join(experimentSubdirectory(stateDir, 'hypotheses'), `${id}.json`));
  if (!hypothesis) throw new Error(`Hypothesis ${id} is not registered; register it before finalizing`);
  const result = input.result;
  if (!experimentResults.includes(result as never)) throw new Error('--result must be supported, rejected or inconclusive');
  const refs = input.evidence ?? [];
  if (refs.length === 0 || refs.length > maxEvidenceRefs) throw new Error(`Provide 1 to ${maxEvidenceRefs} --evidence references`);
  const evidence = refs.map(ref => checkEvidenceRef(stateDir, ref, '--evidence'));
  if (new Set(evidence).size !== evidence.length) throw new Error('--evidence references must be unique');
  const verification = input.verification ?? 'agent-recorded';
  if (verification !== 'agent-recorded' && verification !== 'independent') throw new Error('--verification must be agent-recorded or independent');
  if (verification === 'agent-recorded' && input.verifier !== undefined) throw new Error('--verifier applies only to --verification independent');
  const verifier = verification === 'independent' ? checkEvidenceRef(stateDir, input.verifier ?? '', '--verifier') : undefined;
  const record = {
    version: 1,
    kind: 'experiment',
    experimentId: experiment,
    hypothesisId: id,
    study: hypothesis.study,
    registeredAt: hypothesis.registeredAt,
    observation: boundedText('--observation', input.observation, 1000),
    result,
    decision: boundedText('--decision', input.decision, 500),
    comparison: checkComparison(stateDir, input.comparison ?? '', hypothesis.study === 'retry-analysis-replay'),
    evidence,
    verification: verifier === undefined ? { kind: verification } : { kind: verification, ref: verifier },
    completedAt: now().toISOString(),
  };
  const directory = experimentSubdirectory(stateDir, 'results');
  for (const name of readdirSync(directory, { withFileTypes: true }).map(entry => entry.name)) {
    if (name === `${experiment}.json` || !name.endsWith('.json')) continue;
    if (readExperimentRecord(join(directory, name))?.hypothesisId === id) throw new Error(`Hypothesis ${id} already has a finalized experiment`);
  }
  return storeExperimentRecord(join(directory, `${experiment}.json`), record, 'experiment');
}

export async function dispatchOperator(command: string, args: readonly string[]): Promise<number | undefined> {
  const text = { type: 'string' } as const;
  const flag = { type: 'boolean' } as const;
  const commands: Record<string, { min: number; max: number; options: ParseArgsConfig['options'] }> = {
    init: { min: 1, max: 1, options: {} },
    status: { min: 1, max: 3, options: { json: flag } },
    telemetry: { min: 1, max: 1, options: { json: flag } },
    events: { min: 1, max: 1, options: { follow: flag, kind: text, goal: text, limit: text, pretty: flag } },
    story: { min: 2, max: 3, options: { format: text, write: text, scorecard: text } },
    'prepare-review': { min: 6, max: 6, options: {} },
    pause: { min: 1, max: 1, options: { reason: text } },
    resume: { min: 1, max: 1, options: {} },
    drain: { min: 1, max: 1, options: { reason: text } },
    retry: { min: 2, max: 2, options: { guidance: text, once: flag } },
    dismiss: { min: 2, max: 2, options: { reason: text } },
    approve: { min: 2, max: 2, options: { attempt: text, commit: text, note: text } },
    reject: { min: 2, max: 2, options: { attempt: text, commit: text, reason: text } },
    hypothesis: { min: 2, max: 2, options: { claim: text, baseline: text, comparison: text, rule: text, 'replay-study': text } },
    'finalize-experiment': { min: 2, max: 2, options: { experiment: text, observation: text, result: text, decision: text, comparison: text,
      evidence: { type: 'string', multiple: true }, verification: text, verifier: text } },
  };
  if (!Object.hasOwn(commands, command)) return undefined;
  const spec = commands[command];
  const { positionals, values } = parseArgs({ args: [...args], options: spec.options, allowPositionals: true, strict: true });
  if (positionals.length < spec.min || positionals.length > spec.max) throw new Error(`Invalid arguments for ${command}; see --help`);
  const [first, second, third] = positionals;
  const value = (name: string) => {
    const option = values[name];
    return typeof option === 'string' ? option : undefined;
  };
  if (command === 'init') {
    const { initRepository, formatInitResult } = await import('./native_init.ts');
    console.log(formatInitResult(initRepository(first)));
  } else if (command === 'status') {
    const { buildOperatorStatus, formatOperatorStatus, formatOperatorStatusJson } = await import('./native_status.ts');
    const status = buildOperatorStatus({ target: first, stateDir: second ?? '.maxxing/state', goalsSource: third,
      needsYouLimit: values.json ? Infinity : undefined });
    console.log(values.json ? singleRootJson(formatOperatorStatusJson(status)) : formatOperatorStatus(status));
    return status.git.error ? 1 : 0;
  } else if (command === 'telemetry') {
    const telemetry = buildTelemetry(first);
    console.log(values.json ? singleRootJson(stringifyContractJson(telemetry, 'telemetry', 2)) : formatTelemetry(telemetry));
  } else if (command === 'prepare-review') {
    const { prepareReview } = await import('./native_review_draft.ts');
    const draft = await prepareReview(first, second, third, positionals[3], positionals[4], positionals[5]);
    console.log(singleRootJson(stringifyContractJson(draft, 'review draft', 2)));
  } else if (command === 'hypothesis') {
    const record = registerHypothesis(first, { id: second, claim: value('claim'), baseline: value('baseline'), comparison: value('comparison'),
      rule: value('rule'), replayStudy: value('replay-study') });
    console.log(JSON.stringify(record, null, 2));
  } else if (command === 'finalize-experiment') {
    const evidence = values.evidence;
    const record = finalizeExperiment(first, { id: second, experiment: value('experiment'), observation: value('observation'), result: value('result'),
      decision: value('decision'), comparison: value('comparison'), evidence: Array.isArray(evidence) ? evidence.map(String) : [],
      verification: value('verification'), verifier: value('verifier') });
    console.log(JSON.stringify(record, null, 2));
  } else if (command === 'story') {
    const { formatStory, loadStory, writeStory } = await import('./native_story.ts');
    const format = value('format') ?? 'md';
    if (format !== 'md' && format !== 'json') throw new Error('--format must be md or json');
    const story = loadStory({ target: first, stateDir: second, goalsSource: third, scorecard: value('scorecard') });
    const rendered = formatStory(story, format);
    const output = format === 'json' ? singleRootJson(rendered) : rendered;
    const path = value('write');
    if (path === undefined) process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
    else writeStory(path, output);
  } else if (command === 'events') {
    const { followEvents, readEvents } = await import('./native_status.ts');
    requireDirectory(first);
    const goalId = value('goal');
    if (goalId !== undefined && !isGoalId(goalId)) throw new Error('Invalid --goal');
    const rawLimit = value('limit') ?? '100';
    const limit = Number(rawLimit);
    if (!/^[1-9]\d*$/.test(rawLimit) || !Number.isSafeInteger(limit)) throw new Error('--limit must be a positive integer');
    const kind = value('kind');
    const onEvent = (event: EventRecord) => console.log(values.pretty ? formatEventLine(event) : singleRootJson(stringifyContractJson(event, 'event')));
    for (const event of readEvents(first, { kind, goalId, limit })) onEvent(event);
    if (values.follow) {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        await followEvents(first, { kind, goalId, signal: controller.signal, onEvent });
      } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      }
    }
  } else {
    const actions = await import('./native_actions.ts');
    switch (command) {
      case 'pause': actions.pauseEngine(first, value('reason')); break;
      case 'resume': actions.resumeEngine(first); break;
      case 'drain': actions.drainEngine(first, value('reason')); break;
      case 'retry': actions.requestGoalRetry(first, second, value('guidance'), { once: values.once === true }); break;
      case 'dismiss': actions.dismissGoal(first, second, value('reason')); break;
      case 'approve':
      case 'reject': {
        const expectedAttemptId = value('attempt');
        const expectedCommit = value('commit');
        if (!expectedAttemptId || !expectedCommit) throw new Error(`${command} requires --attempt and --commit`);
        actions.decideApproval(first, second, { decision: command, expectedAttemptId, expectedCommit,
          feedback: value(command === 'approve' ? 'note' : 'reason') });
        break;
      }
    }
  }
  return 0;
}
