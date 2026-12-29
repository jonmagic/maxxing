import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEngineEvents } from './native_events.ts';
import { formatEventLine } from './native_operator_cli.ts';
import { readEvents } from './native_operator_state.ts';
import { parseTargetSettings } from './native_target.ts';
import { runTargetQueue } from './native_target_queue.ts';
import { workspaceReport } from './native_workspace_evidence.ts';

const marker = 'PRIVATE-MARKER-4f1c';
const lines = (...rows: object[]) => Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const start = (id: string, toolName: string) => ({ type: 'tool.execution_start', data: { toolCallId: id, toolName, arguments: { path: marker } } });
const done = (id: string, success: unknown) => ({ type: 'tool.execution_complete', data: { toolCallId: id, success, error: marker } });
const result = { type: 'result', exitCode: 0 };
const assistant = { type: 'assistant.message', data: { content: `I edited the file ${marker}` } };

export async function validateWorkspaceEvidenceFixture(): Promise<void> {
  const reports: [string, Buffer, string][] = [
    ['write', lines(start('a', 'edit'), done('a', true), result), 'write-reported'],
    ['patch', lines(start('a', 'view'), done('a', true), start('b', 'apply_patch'), done('b', true), result), 'write-reported'],
    ['failed', lines(start('a', 'create'), done('a', false), result), 'tool-failure-reported'],
    ['claim', lines(assistant, result), 'unknown'],
    ['read-only', lines(start('a', 'view'), done('a', true), result), 'unknown'],
    ['unknown-tool', lines(start('a', 'bash'), done('a', true), result), 'unknown'],
    ['no-result', lines(start('a', 'edit'), done('a', true)), 'unknown'],
    ['failed-result', lines(start('a', 'edit'), done('a', true), { type: 'result', exitCode: 1 }), 'unknown'],
    ['two-results', lines(start('a', 'edit'), done('a', true), result, result), 'unknown'],
    ['incomplete', lines(start('a', 'edit'), result), 'unknown'],
    ['complete-first', lines(done('a', true), start('a', 'edit'), result), 'unknown'],
    ['orphan', lines(done('a', true), result), 'unknown'],
    ['blank-id', lines(start(' ', 'edit'), done(' ', true), result), 'unknown'],
    ['non-boolean', lines(start('a', 'edit'), done('a', 'true'), result), 'unknown'],
    ['duplicate-start', lines(start('a', 'edit'), start('a', 'edit'), done('a', true), result), 'unknown'],
    ['duplicate-complete', lines(start('a', 'edit'), done('a', true), done('a', false), result), 'unknown'],
    ['contradictory', lines(start('a', 'edit'), done('a', false), start('b', 'edit'), done('b', true), result), 'unknown'],
    ['malformed', Buffer.concat([lines(start('a', 'edit'), done('a', true)), Buffer.from('{oops\n'), lines(result)]), 'unknown'],
    ['duplicate-key', Buffer.from(`{"type":"result","exitCode":0,"exitCode":0}\n`), 'unknown'],
    ['invalid-utf8', Buffer.from([0xff, 0x0a]), 'unknown'],
  ];
  for (const [name, bytes, expected] of reports) assert.equal(workspaceReport(bytes), expected, name);

  const root = mkdtempSync(join(realpathSync(tmpdir()), 'maxxing-evidence-fixture-'));
  const base = '1'.repeat(40);
  const copilotBuilder = { provider: 'copilot', model: 'fixture-builder', effort: 'low' } as const;
  const openAiBuilder = { provider: 'openai', model: 'fixture-openai', effort: 'low' } as const;
  const copilotReviewer = { provider: 'copilot', model: 'fixture-reviewer', effort: 'low' } as const;
  const settingsBytes = Buffer.from(JSON.stringify({
    branch: 'main', editable: ['file.txt'], protected: [], builderMode: 'workspace',
    checks: [['true']], health: [['true']], landing: 'local',
  }));
  const settings = parseTargetSettings(settingsBytes);
  const goal = { id: 'evidence-fixture', ambitionId: 'fixture', title: 'Edit', body: 'Edit the file.',
    editableFiles: ['file.txt'], contextFiles: [], checks: [{ args: ['true'], expectedOutput: '' }] };
  const queue = { goals: [goal], openAiCallsPerDay: 0, retryFailedCandidate: false, openAiBuilder, copilotBuilder, copilotReviewer };
  try {

    const cases: [string, 'change' | 'restore' | 'none', Buffer, string][] = [
      ['changed', 'change', lines(assistant, result), 'edits-observed'],
      ['changed-despite-failure', 'change', lines(start('a', 'edit'), done('a', false), result), 'edits-observed'],
      ['restored', 'restore', lines(start('a', 'edit'), done('a', true), result), 'write-reported'],
      ['unchanged-after-write', 'none', lines(start('a', 'apply_patch'), done('a', true), result), 'write-reported'],
      ['failed-edit', 'none', lines(start('a', 'edit'), done('a', false), result), 'tool-failure-reported'],
      ['claim-only', 'none', lines(assistant, result), 'unknown'],
      ['missing-tool-data', 'none', Buffer.from('not json\n'), 'unknown'],
      ['ambiguous', 'none', lines(start('a', 'edit'), done('a', true), done('a', true), result), 'unknown'],
    ];
    for (const [name, action, output, label] of cases) {
      const stateDir = join(root, `state-${name}`);
      mkdirSync(stateDir);
      // History written before this event kind existed must stay readable.
      writeFileSync(join(stateDir, 'events.jsonl'), JSON.stringify({ version: 1, ts: '2020-01-01T00:00:00.000Z', kind: 'goal.queued', summary: 'Old', goalId: 'old' }) + '\n', { mode: 0o600 });
      let stopped = false;
      let swaps = 0;
      const run = runTargetQueue('bare', 'state', 'manifest', 'settings', {
        read: () => settingsBytes,
        parseSettings: () => settings,
        parseQueue: () => queue,
        storage: () => ({ store: '/bare', stateDir }),
        async state(_directory, use) {
          await use({
            reserve: () => false,
            newAttempt: () => ({ id: 'attempt-1', write() {} }),
            events: openEngineEvents(stateDir),
          } as never);
        },
        async pin(_store, _allow, phase) {
          return { repositoryId: 'fixture', commit: base, tree: base, async completed() { return false; },
            async regularPaths() { return ['file.txt']; },
            async readBlob() { return Buffer.from('before\n'); },
            async stage() { assert.equal(phase, 'candidate'); stopped = true; throw new Error('stop after evidence'); },
            async compareAndSwap() { swaps++; } } as never;
        },
        scratch: async (_store, _state, use) => use(join(root, name)),
        async workspaceEdits(options) {
          // Compares the tree the builder leaves with the one it was given, as the production collector does.
          const workspace = join(root, name);
          mkdirSync(workspace);
          writeFileSync(join(workspace, 'file.txt'), 'before\n');
          await options.builder!(workspace, workspace, options.prompt, options.route);
          const content = readFileSync(join(workspace, 'file.txt'));
          if (content.toString() === 'before\n') throw new Error('Workspace builder made no edits');
          return [{ path: 'file.txt', content }];
        },
        async workspaceBuilder(workspace, _session, _prompt, _route, report) {
          if (action === 'change') writeFileSync(join(workspace, 'file.txt'), 'after\n');
          if (action === 'restore') {
            writeFileSync(join(workspace, 'file.txt'), 'after\n');
            writeFileSync(join(workspace, 'file.txt'), 'before\n');
          }
          report?.(workspaceReport(output));
        },
      }, { control: {
        boundary: () => ({ stop: undefined, dismissed: new Set<string>(), retries: new Set<string>() }),
        retry: () => undefined,
        async approve() { assert.fail('Unexpected approval'); },
      } } as never);
      await assert.rejects(run, action === 'change' ? /stop after evidence/ : /^Error: Workspace builder made no edits$/, name);
      assert.equal(stopped, action === 'change', name);
      assert.equal(swaps, 0, name);

      const events = readEvents(stateDir);
      assert.ok(events.some(event => event.kind === 'goal.queued' && event.summary === 'Old'), name);
      const evidence = events.filter(event => event.kind === 'workspace.evidence');
      assert.equal(evidence.length, 1, name);
      assert.equal(evidence[0].summary, `Workspace evidence: ${label}`, name);
      assert.match(formatEventLine(evidence[0]), new RegExp(`workspace\\.evidence  evidence-fixture  Workspace evidence: ${label}$`), name);
      assert.ok(!readFileSync(join(stateDir, 'events.jsonl'), 'utf8').includes(marker), name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
