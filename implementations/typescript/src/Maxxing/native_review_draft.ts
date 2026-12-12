import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { readLocalBytes, sanitizeSummary } from './native_events.ts';
import { evidenceDirectory } from './native_failures.ts';
import { pinTargetGit } from './native_git.ts';
import { readGoalSource } from './native_goal_source.ts';
import { singleGoalManifest, splitLoopManifest } from './native_loop.ts';
import { needsApproval } from './native_operator_gate.ts';
import { readEvidenceJournal, readJsonFile } from './native_operator_state.ts';
import { verifiedLanding } from './native_scorecard.ts';
import { parseTargetSettings, pathAllowed } from './native_target.ts';
import { checkTargetStoragePaths, parseTargetQueue } from './native_target_manifest.ts';
import { readTargetDocument, targetTrailers } from './native_target_queue.ts';

function requireDraft(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(`Cannot prepare review: ${reason}`);
}

export async function prepareReview(repository: string, state: string, manifest: string, settingsPath: string, base: string, head: string) {
  const store = realpathSync.native(repository);
  const stateDir = checkTargetStoragePaths(store, state);
  const settingsBytes = readTargetDocument(settingsPath);
  const settings = parseTargetSettings(settingsBytes);
  requireDraft(settings.branch === 'main' && settings.landing === 'local', 'expected a local main target');
  const git = await pinTargetGit(store, path => pathAllowed(settings, path));
  const range = await git.reviewRange(base, head);
  requireDraft(settingsBytes.equals(readTargetDocument(settingsPath)), 'settings changed during review');
  const source = readGoalSource(manifest, readTargetDocument, true);
  const { queue } = splitLoopManifest(source.input);
  const admitted = readJsonFile(join(stateDir, 'admitted.json'));
  requireDraft(admitted === undefined || Array.isArray(admitted), 'invalid admitted goals');
  const all = splitLoopManifest({ ...queue, goals: [...queue.goals, ...(admitted ?? [])] });
  requireDraft(new Set(all.goals.map(g => g.id)).size === all.goals.length, 'duplicate goal ID');
  const events = readEvidenceJournal(stateDir);
  requireDraft(events, 'missing event journal');
  const commits = range.map(({ patch, ...landing }) => {
    const { goalId, attemptId, commit, contractHash, ambitionId, files } = landing;
    const [goal] = parseTargetQueue(Buffer.from(singleGoalManifest(all.queue, goalId)), settings).goals;
    const expected = targetTrailers(goal, source.markdown.get(goalId)?.contractHash);
    requireDraft(expected['Contract-Hash'] === contractHash && goal.ambitionId === ambitionId &&
      files.every(file => goal.editableFiles.includes(file)), 'contract or paths changed');
    const attempt = events.filter(e => e.attemptId === attemptId);
    requireDraft(verifiedLanding(stateDir, landing, attempt, settings), 'missing or mismatched verification evidence');
    if (needsApproval(goal.editableFiles, goal.approval, source.steering) || attempt.some(e => e.kind === 'approval.requested')) {
      const decisions = attempt.filter(e => e.kind === 'approval.decided');
      requireDraft(decisions.length === 1 && decisions[0].goalId === goalId && decisions[0].commit === commit &&
        decisions[0].outcome === 'approve', 'missing operator approval');
    }
    const folder = evidenceDirectory(stateDir, attemptId);
    requireDraft(folder && readLocalBytes(join(folder, 'candidate.diff'))?.equals(patch), 'reviewed diff does not match Git');
    return { ...landing, title: sanitizeSummary(goal.title) };
  });
  const count = (n: number, name: string) => `${n} ${name}${n === 1 ? '' : 's'}`;
  const title = commits.length === 1 ? commits[0].title : `${commits[0].title} and ${count(commits.length - 1, 'other change')}`;
  const body = [
    '## Changes', '',
    ...commits.map(c => `- ${c.title.replace(/([\\`*_[\]<>|])/g, '\\$1')} (\`${c.commit}\`)`),
    '', '## Verification', '',
    `Each change passed ${count(settings.checks.length, 'check')}, independent review and ${count(settings.health.length, 'health check')}.`,
    '', `Review range: \`${base}..${head}\`.`,
  ].join('\n');
  return { kind: 'review-draft', status: 'needs-human', base, head, title, body, commits };
}
