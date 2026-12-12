import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyFailure, failureSignature } from './native_failures.ts';

export type ImprovementProposal = {
  id: string; signature: string; category: string; goals: string[]; occurrences: number;
  evidencePaths: string[]; markdownDraft: string;
};
export type ImprovementReport = { proposals: ImprovementProposal[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; }
}

type Group = { signature: string; category: string; goals: Set<string>; occurrences: number; evidence: Set<string>; reason?: string };

function draft(id: string, group: Group, goals: string[], evidencePaths: string[]): string {
  const title = `Eliminate recurring ${group.category} failure`;
  return [
    '---', `id: ${id}`, `title: ${title}`, '---', '',
    `# ${title}`, '',
    `Failure signature \`${group.signature}\` (category \`${group.category}\`) occurred ${group.occurrences} times across ${goals.length} goals: ${goals.join(', ')}.`, '',
    ...(group.reason ? [`Latest recorded reason: ${group.reason.replace(/\s+/g, ' ').slice(0, 300)}`, ''] : []),
    '## Evidence', '',
    ...(evidencePaths.length ? evidencePaths.map(path => `- \`${path}\``) : ['- No attempt evidence recorded.']), '',
    '## Acceptance', '',
    '- Identify the shared root cause and fix it in code rather than documenting a workaround.',
    '- Add an executable guardrail (a deterministic fixture check or lint) that fails if the pattern recurs.',
    '- Keep any prose rule brief and only as a pointer to the executable guardrail.', '',
  ].join('\n');
}

export function findImprovementProposals(stateDir: string): ImprovementReport {
  const groups = new Map<string, Group>();
  const note = (goal: string, signature: string, category: string, count: number, attempt?: string, reason?: string) => {
    let group = groups.get(signature);
    if (!group) groups.set(signature, group = { signature, category, goals: new Set(), occurrences: 0, evidence: new Set() });
    group.goals.add(goal);
    group.occurrences += count;
    if (attempt && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(attempt)) group.evidence.add(`evidence/${attempt}`);
    if (reason) group.reason = reason;
  };

  const history = readJson(join(stateDir, 'attempt-history.json'));
  if (isRecord(history)) {
    for (const entry of Object.values(history)) {
      if (!isRecord(entry) || typeof entry.goalId !== 'string' || !isRecord(entry.history) || !Array.isArray(entry.history.attempts)) continue;
      const diagnostic = typeof entry.history.diagnostic === 'string' ? entry.history.diagnostic : '';
      for (const row of entry.history.attempts) {
        if (!isRecord(row) || row.outcome !== 'failed' || typeof row.category !== 'string') continue;
        const signature = typeof row.signature === 'string' && row.signature ? row.signature : failureSignature(row.category, diagnostic);
        note(entry.goalId, signature, row.category, 1, typeof row.attempt === 'string' ? row.attempt : undefined, diagnostic || undefined);
      }
    }
  }

  const failures = readJson(join(stateDir, 'failures.json'));
  if (isRecord(failures)) {
    for (const [goal, value] of Object.entries(failures)) {
      if (!isRecord(value) || typeof value.reason !== 'string' || !value.reason) continue;
      const count = typeof value.count === 'number' && Number.isFinite(value.count) && value.count >= 1 ? Math.floor(value.count) : 1;
      const category = classifyFailure(value.reason);
      const signature = failureSignature(category, value.reason);
      // Parking counters summarize failed runs, not additional candidate attempts.
      const additional = groups.get(signature)?.goals.has(goal) ? 0 : count;
      note(goal, signature, category, additional, undefined, value.reason);
    }
  }

  const byId = new Map<string, ImprovementProposal>();
  for (const group of groups.values()) {
    if (group.goals.size < 2) continue;
    const id = `improve-${createHash('sha256').update(group.signature).digest('hex').slice(0, 8)}`;
    if (byId.has(id)) continue;
    const goals = [...group.goals].sort();
    const evidencePaths = [...group.evidence].sort().slice(0, 5);
    byId.set(id, { id, signature: group.signature, category: group.category, goals, occurrences: group.occurrences,
      evidencePaths, markdownDraft: draft(id, group, goals, evidencePaths) });
  }
  const proposals = [...byId.values()].sort((a, b) =>
    b.goals.length - a.goals.length || b.occurrences - a.occurrences || a.id.localeCompare(b.id));
  return { proposals };
}

export function formatImprovements(report: ImprovementReport): string {
  if (!report.proposals.length) return 'No recurring cross-goal failure signatures found.';
  return ['Improvement proposals (read-only; save a draft to .maxxing/goals/ to schedule it):', '',
    ...report.proposals.flatMap(proposal => [
      `## ${proposal.id}: ${proposal.category} (${proposal.goals.length} goals, ${proposal.occurrences} occurrences)`,
      `goals: ${proposal.goals.join(', ')}`, '', `Draft: .maxxing/goals/${proposal.id}.md`, '', proposal.markdownDraft]),
  ].join('\n');
}

export function formatImprovementsJson(report: ImprovementReport): string {
  return JSON.stringify(report, null, 2);
}
