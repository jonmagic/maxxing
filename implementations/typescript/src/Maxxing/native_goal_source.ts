import { lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseJson } from './native_contracts.ts';
import { findCycle, loadMarkdownGoals, toGoalContract, toTargetGoal, type MarkdownGoal } from './native_markdown_goals.ts';
import { loadSteering, type Steering } from './native_steering.ts';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function loadQueueSteering(source: string): Steering | undefined {
  for (let root = dirname(resolve(source)); ; root = dirname(root)) {
    if (['.maxxing', 'maxxing.json', 'maxxing/ambition.md', 'maxxing/hills.md', 'maxxing/constraints.md']
      .some(path => lstatSync(join(root, path), { throwIfNoEntry: false }))) return loadSteering(root);
    if (dirname(root) === root || lstatSync(join(root, '.git'), { throwIfNoEntry: false })) return undefined;
  }
}

export type GoalSource = Readonly<{
  input: unknown;
  markdown: ReadonlyMap<string, MarkdownGoal>;
  steering?: Steering;
}>;

export function readGoalSource(path: string, read: (path: string) => Buffer, target = false): GoalSource {
  const steering = loadQueueSteering(path);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    return { input: parseJson(decoder.decode(read(path))), markdown: new Map(), steering };
  }
  const set = loadMarkdownGoals(path);
  for (const invalid of set.invalid) console.error(`Invalid Markdown goal ${invalid.id}: ${invalid.error}`);
  const markdown = new Map(set.goals.map(goal => [goal.id, goal]));
  const graph = new Map(set.goals.map(({ id, dependsOn }) => [id, dependsOn]));
  const cycle = findCycle(graph);
  if (cycle) throw new Error(`Markdown goal dependency cycle: ${cycle.join(' -> ')}`);
  // Use the ordinary queue parsers after converting Markdown, so the same path and check constraints apply.
  const goals = [...set.goals].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id)).map(goal => ({
    ...(target ? toTargetGoal(goal) : toGoalContract(goal, { language: 'typescript' })),
    approval: goal.approval,
    dependsOn: goal.dependsOn,
  }));
  const objective = steering?.ambition?.text;
  return {
    markdown, steering,
    input: {
      openAiCallsPerDay: 0,
      openAiBuilder: { provider: 'openai', model: 'gpt-5.3-codex', effort: 'low' },
      copilotBuilder: { provider: 'copilot', model: 'claude-sonnet-5.5', effort: 'low' },
      copilotReviewer: { provider: 'copilot', model: 'gpt-5.3-codex', effort: 'low' },
      ...(objective ? { objective } : {}), goals,
    },
  };
}
