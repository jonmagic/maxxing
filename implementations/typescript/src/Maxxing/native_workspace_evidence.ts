import { parseJson } from './native_contracts.ts';

export type WorkspaceReport = 'write-reported' | 'tool-failure-reported' | 'unknown';

const writers = new Set(['edit', 'create', 'apply_patch']);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const callId = (data: unknown): string | undefined => record(data) && typeof data.toolCallId === 'string' &&
  data.toolCallId.trim() !== '' ? data.toolCallId : undefined;

// Reads only tool lifecycle structure; text, arguments, paths and errors are never inspected or returned.
export function workspaceReport(bytes: Buffer): WorkspaceReport {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const rows = text.split('\n').filter(line => line.trim() !== '').map(line => parseJson(line));
    const last = rows.length - 1;
    let results = 0;
    const started = new Map<string, boolean>();
    const outcomes = new Map<string, boolean>();
    rows.forEach((row, index) => {
      if (!record(row) || typeof row.type !== 'string') throw new Error('ambiguous');
      if (row.type === 'result') {
        if (index !== last || row.exitCode !== 0 || ++results > 1) throw new Error('ambiguous');
      } else if (row.type === 'tool.execution_start') {
        const id = callId(row.data);
        if (id === undefined || started.has(id) || typeof (row.data as Record<string, unknown>).toolName !== 'string') throw new Error('ambiguous');
        started.set(id, writers.has((row.data as Record<string, unknown>).toolName as string));
      } else if (row.type === 'tool.execution_complete') {
        const id = callId(row.data);
        if (id === undefined || !started.has(id) || outcomes.has(id)) throw new Error('ambiguous');
        const success = (row.data as Record<string, unknown>).success;
        if (typeof success !== 'boolean') throw new Error('ambiguous');
        outcomes.set(id, success);
      }
    });
    if (results !== 1) return 'unknown';
    const writes = [...started].filter(([, writer]) => writer).map(([id]) => id);
    if (writes.length === 0 || writes.some(id => !outcomes.has(id))) return 'unknown';
    const successes = new Set(writes.map(id => outcomes.get(id)));
    if (successes.size !== 1) return 'unknown';
    return successes.has(true) ? 'write-reported' : 'tool-failure-reported';
  } catch {
    return 'unknown';
  }
}
