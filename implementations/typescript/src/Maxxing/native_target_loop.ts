import { mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { EngineFailure } from './native_failures.ts';
import { pinTargetGit } from './native_git.ts';
import { readGoalSource } from './native_goal_source.ts';
import { runInference } from './native_inference.ts';
import { observeMarkdownQueue, parseFailures, readPlannerTree, recordFailure, repositoryLoopState, runLoop, singleGoalManifest, splitLoopManifest, type PlannerIO } from './native_loop.ts';
import { openOperatorGate } from './native_operator_gate.ts';
import { targetHillIds } from './native_planner.ts';
import { recoverBrokenLanding, RollbackApplied } from './native_rollback.ts';
import { withQueueState } from './native_state.ts';
import { parseTargetSettings, pathAllowed } from './native_target.ts';
import { checkTargetStoragePaths, parseTargetQueue } from './native_target_manifest.ts';
import { checkoutTargetTree, checkTargetTipHealth, readTargetDocument, runTargetQueue, scratch, targetTrailers } from './native_target_queue.ts';
import { runCopilotWorkspacePlanner } from './native_workspace_copilot.ts';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export async function runTargetLoop(repository: string, state: string, manifest: string, settingsPath: string, signal?: AbortSignal,
  infer: typeof runInference = runInference): Promise<number> {
  const store = realpathSync.native(resolve(repository));
  const stateDir = checkTargetStoragePaths(store, state);
  const settingsBytes = readTargetDocument(settingsPath);
  const settings = parseTargetSettings(settingsBytes);
  if (settings.landing !== 'local' || settings.branch !== 'main') {
    throw new Error('Target loop requires local landing on main');
  }
  const source = readGoalSource(manifest, readTargetDocument, true);
  const decoded = splitLoopManifest(source.input);
  const { goals, queue, objective, regressionChecks } = decoded;
  if (regressionChecks !== undefined) throw new Error('Target regression checks belong in the settings file');
  const parsed = parseTargetQueue(Buffer.from(JSON.stringify(queue)), settings, objective !== undefined);
  const ambitions = new Set(parsed.goals.map(goal => goal.ambitionId));
  const hillIds = targetHillIds(source.steering?.hills?.text ?? '');
  const scope = (path: string) => pathAllowed(settings, path);
  const pin = () => pinTargetGit(store, scope, undefined, 'preflight');
  const files = repositoryLoopState(stateDir, path => decoder.decode(readTargetDocument(path)));
  const currentSource = () => {
    const current = readGoalSource(manifest, readTargetDocument, true);
    return JSON.stringify(current.input) === JSON.stringify(source.input) &&
      current.steering?.steeringHash === source.steering?.steeringHash &&
      readTargetDocument(settingsPath).equals(settingsBytes);
  };
  const manifestFor = (id: string, admitted?: Record<string, unknown>) =>
    Buffer.from(singleGoalManifest(admitted === undefined ? queue : { ...queue, goals: [admitted] }, id));
  const result = await withQueueState(stateDir, async lease => {
    lease.events.emit({ kind: 'engine.started', summary: 'Native target loop started' });
    observeMarkdownQueue(stateDir, source, lease.events);
    const operator = openOperatorGate(stateDir, lease.events, signal);
    const planner: PlannerIO | undefined = objective === undefined ? undefined : {
      ...files,
      objective,
      reviewer: parsed.copilotReviewer,
      manifestGoals: [],
      ambitionId: source.steering?.hills || ambitions.size > 1 ? 'unassigned' : parsed.goals[0]?.ambitionId ?? 'target-objective',
      target: { scope, checks: settings.checks, workspace: settings.builderMode === 'workspace', hillIds },
      evidence(id, admitted) {
        const [goal] = parseTargetQueue(manifestFor(id, admitted), settings).goals;
        return lease.history.evidence(targetTrailers(goal, source.markdown.get(id)?.contractHash)['Contract-Hash']);
      },
      planInWorkspace: settings.builderMode === 'workspace' ? (tip, prompt) =>
        lease.connectivity.call(parsed.copilotReviewer, () => scratch(store, stateDir, async root => {
          const workspace = join(root, 'workspace');
          const session = join(root, 'session');
          await checkoutTargetTree(store, tip, workspace);
          mkdirSync(session, { mode: 0o700 });
          return runCopilotWorkspacePlanner(workspace, session, prompt, parsed.copilotReviewer);
        })) : undefined,
      steering: source.steering,
      readTip: async () => (await pin()).commit,
      readTree: request => readPlannerTree(store, request),
      readObjective: () => currentSource() ? objective : undefined,
      infer: (route, prompt) => lease.connectivity.call(route, () => infer(route, prompt)),
      now: Date.now,
    };
    let healthyTip: string | undefined;
    let scanned: Awaited<ReturnType<typeof pin>> | undefined;
    try {
      return await runLoop(goals, {
        async readLanded(landingTip, ids, admitted) {
          const git = await pin();
          scanned = git;
          if (landingTip !== undefined && git.commit !== landingTip) throw new EngineFailure('superseded', 'Target changed while reading landed goals');
          if (git.commit !== healthyTip) {
            const landing = await git.landing();
            if (landing) {
              const attempt = lease.newAttempt();
              const activity = lease.events.begin({ goalId: landing.goal, contractHash: landing.contractHash,
                attemptId: attempt.id, attemptNumber: 1, strategy: 'direct', phase: 'health-checking',
                provider: 'local', model: 'local', baseCommit: git.commit });
              try {
                const recovered = await recoverBrokenLanding(git, (tree, phase) => {
                  if (phase === 'rollback') activity.phase('rolling-back');
                  return checkTargetTipHealth(store, stateDir, settings, tree, attempt, phase);
                }, lease.events, landing);
                if (recovered) throw new RollbackApplied(recovered);
              } finally { activity.close(); }
            }
            healthyTip = git.commit;
          }
          return git.completedGoals(Array.from(ids, id => {
            const [goal] = parseTargetQueue(manifestFor(id, admitted.get(id)), settings).goals;
            return targetTrailers(goal, source.markdown.get(id)?.contractHash);
          }));
        },
        async runGoal(id, admitted, guidance, finalAttempt) {
          const goalManifest = manifestFor(id, admitted);
          await runTargetQueue(store, stateDir, manifest, settingsPath, {
            // Reuse the verified history from this scheduling decision only.
            // A changed store must go through a fresh scan and health check.
            async pin() {
              const git = scanned;
              scanned = undefined;
              if (!git) throw new EngineFailure('superseded', 'Missing target scan before dispatch');
              await git.revalidate();
              return git;
            },
            read: path => path === settingsPath ? settingsBytes : goalManifest,
            state: (_directory, use) => use(lease),
            infer,
          }, { control: operator, steering: source.steering, markdown: source.markdown.get(id), guidance,
            triageCurrent: finalAttempt && settings.builderMode === 'workspace' ? currentSource : undefined });
        },
        reportFailure(id, error) {
          console.error(`Goal ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
        },
      }, planner, files, lease, operator, id => source.markdown.get(id)?.maxAttempts ?? 2);
    } catch (error) {
      if (!(error instanceof RollbackApplied)) throw error;
      console.error(error.message);
      const { goal } = error.recovery;
      const failures = recordFailure(parseFailures(files.readFailures()), goal, error.message, false);
      files.writeState('failures.json', failures);
      if (failures[goal].count >= 2) lease.history.escalate(goal, undefined, 'health-failed');
      return { line: `wait rollback ${error.recovery.goal}`, status: 1 };
    }
  });
  console.log(result.line);
  return result.status;
}
