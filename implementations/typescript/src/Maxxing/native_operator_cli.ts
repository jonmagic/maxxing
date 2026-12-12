import { parseArgs, type ParseArgsConfig } from 'node:util';
import { stringifyContractJson } from './native_contracts.ts';
import { singleRootJson } from './native_command.ts';
import { buildTelemetry, isGoalId, requireDirectory, type EventRecord, type Telemetry } from './native_operator_state.ts';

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
    retry: { min: 2, max: 2, options: { guidance: text } },
    dismiss: { min: 2, max: 2, options: { reason: text } },
    approve: { min: 2, max: 2, options: { attempt: text, commit: text, note: text } },
    reject: { min: 2, max: 2, options: { attempt: text, commit: text, reason: text } },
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
      case 'retry': actions.requestGoalRetry(first, second, value('guidance')); break;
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
