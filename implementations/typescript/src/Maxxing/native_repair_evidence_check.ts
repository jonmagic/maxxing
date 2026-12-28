import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEngineEvents } from './native_events.ts';
import { openFailureHistory } from './native_failures.ts';
import { readEvents } from './native_operator_state.ts';
import { parseTargetSettings } from './native_target.ts';
import { runTargetQueue } from './native_target_queue.ts';
import { workspaceReport } from './native_workspace_evidence.ts';

const marker = 'PRIVATE-MARKER-9b2e';
const lines = (...rows: object[]) => Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const start = (id: string, toolName: string) => ({ type: 'tool.execution_start', data: { toolCallId: id, toolName, arguments: { path: marker } } });
const done = (id: string, success: unknown) => ({ type: 'tool.execution_complete', data: { toolCallId: id, success, error: marker } });
const result = { type: 'result', exitCode: 0 };
const assistant = { type: 'assistant.message', data: { content: `I edited the file ${marker}` } };
const treeOf = (content: Buffer) => createHash('sha1').update(content).digest('hex');
const labels = ['edits-observed', 'write-reported', 'tool-failure-reported', 'unknown'];

export async function validateRepairEvidenceFixture(): Promise<void> {
  const cases: [string, 'none' | 'change', Buffer, string, RegExp][] = [
    ['unchanged', 'none', lines(assistant, result), 'unknown', /^Repair stalled: candidate repeats an earlier rejection$/],
    ['write-unchanged', 'none', lines(start('a', 'edit'), done('a', true), result), 'write-reported', /^Repair stalled: candidate repeats/],
    ['failure-unchanged', 'none', lines(start('a', 'edit'), done('a', false), result), 'tool-failure-reported', /^Repair stalled: candidate repeats/],
    ['new-edit', 'change', lines(start('a', 'edit'), done('a', false), result), 'edits-observed', /^Target checks rejected the candidate/],
  ];
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'maxxing-repair-evidence-fixture-'));
  const base = '1'.repeat(40);
  const original = Buffer.from('before\n');
  const rejected = Buffer.from('rejected\n');
  const route = { provider: 'copilot', model: 'fixture-builder', effort: 'low' } as const;
  const openAiBuilder = { provider: 'openai', model: 'fixture-openai', effort: 'low' } as const;
  const reviewer = { provider: 'copilot', model: 'fixture-reviewer', effort: 'low' } as const;
  const settingsBytes = Buffer.from(JSON.stringify({
    branch: 'main', editable: ['file.txt'], protected: [], builderMode: 'workspace',
    checks: [['true']], health: [['true']], landing: 'local',
  }));
  const settings = parseTargetSettings(settingsBytes);
  const goal = { id: 'repair-evidence-fixture', ambitionId: 'fixture', title: 'Edit', body: 'Edit the file.',
    editableFiles: ['file.txt'], contextFiles: [], checks: [{ args: ['true'], expectedOutput: '' }] };
  const queue = { goals: [goal], openAiCallsPerDay: 0, retryFailedCandidate: true, openAiBuilder,
    copilotBuilder: route, copilotReviewer: reviewer };
  try {
    for (const [name, action, output, label, rejection] of cases) {
      const stateDir = join(root, `state-${name}`);
      mkdirSync(stateDir);
      const events = openEngineEvents(stateDir);
      const trees = new Map<string, Buffer>([[treeOf(rejected), rejected]]);
      const writes: [string, string][] = [];
      const seen: (string | undefined)[] = [];
      let ledger: Buffer | undefined;
      let builds = 0;
      let swaps = 0;
      let gates = 0;
      let pinnedStages = 0;
      const run = runTargetQueue('bare', 'state', 'manifest', 'settings', {
        read: () => settingsBytes,
        parseSettings: () => settings,
        parseQueue: () => queue,
        storage: () => ({ store: '/bare', stateDir }),
        async state(_directory, use) {
          let next = 0;
          await use({
            reserve: () => false,
            newAttempt: () => {
              const id = `attempt-${++next}`;
              return { id, write(file: string) { writes.push([id, file]); } };
            },
            events,
            history: openFailureHistory(stateDir, events),
            repair: { read: () => ledger, write(bytes: Buffer) { ledger = bytes; } },
          } as never);
        },
        async pin() {
          return { commit: base, tree: base, async completed() { return false; },
            async regularPaths() { return ['file.txt']; },
            async readBlob() { return original; },
            async stage(edits: { content: Buffer }[]) { pinnedStages++; return treeOf(edits[0].content); },
            async diff() { return Buffer.from('diff\n'); },
            async candidateCommit() { assert.fail('Unexpected commit'); },
            async compareAndSwap() { swaps++; } } as never;
        },
        scratch: async (_store, _state, use) => use(mkdtempSync(join(root, 'scratch-'))),
        async checkout() {},
        makeTemp() {},
        async gate() {
          gates++;
          return [{ command: ['true'], termination: 'exit', code: 1, stdout: Buffer.from(`failure ${gates}`), stderr: Buffer.alloc(0) }];
        },
        async workspaceEdits(options) {
          const workspace = mkdtempSync(join(root, 'workspace-'));
          // The collector materializes the repair tree, so the builder starts from the rejected candidate.
          writeFileSync(join(workspace, 'file.txt'), options.repairTree ? trees.get(options.repairTree)! : original);
          await options.builder!(workspace, workspace, options.prompt, options.route);
          const content = readFileSync(join(workspace, 'file.txt'));
          if (content.equals(original)) throw new Error('Workspace builder made no edits');
          trees.set(treeOf(content), content);
          // Edits stay relative to the original base, even when they inherit the repair tree.
          return [{ path: 'file.txt', content }];
        },
        async workspaceBuilder(workspace, _session, _prompt, _route, report) {
          const index = builds++;
          seen.push(readFileSync(join(workspace, 'file.txt'), 'utf8'));
          if (index === 0) {
            writeFileSync(join(workspace, 'file.txt'), rejected);
            report?.(workspaceReport(lines(assistant, result)));
            return;
          }
          if (action === 'change') writeFileSync(join(workspace, 'file.txt'), 'fresh\n');
          report?.(workspaceReport(output));
        },
        async stage(_store, _settings, edits) { return { tree: treeOf(edits[0].content) } as never; },
        report() {},
      }, { control: {
        boundary: () => ({ stop: undefined, dismissed: new Set<string>(), retries: new Set<string>() }),
        retry: () => undefined,
        async approve() { assert.fail('Unexpected approval'); },
      } } as never);
      await assert.rejects(run, error => rejection.test((error as Error).message), name);

      assert.deepEqual(seen, ['before\n', 'rejected\n'], name);
      assert.equal(builds, 2, name);
      assert.equal(pinnedStages, 2, name);
      assert.equal(gates, action === 'change' ? 2 : 1, name);
      assert.equal(swaps, 0, name);
      assert.equal(writes.some(([id, file]) => id === 'attempt-2' && file === 'stall.json'), action !== 'change', name);

      const evidence = readEvents(stateDir).filter(event => event.kind === 'workspace.evidence');
      assert.deepEqual(evidence.map(event => [event.attemptId, event.summary]), [
        ['attempt-1', 'Workspace evidence: edits-observed'],
        ['attempt-2', `Workspace evidence: ${label}`],
      ], name);
      for (const event of evidence) assert.ok(labels.includes(event.summary.replace('Workspace evidence: ', '')), name);
      assert.ok(!readFileSync(join(stateDir, 'events.jsonl'), 'utf8').includes(marker), name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
