const usage = `Usage: maxxing-typescript --help | --version | selfcheck
  run-queue BARE_REPO STATE QUEUE_OR_GOALS
  run BARE_REPO STATE QUEUE_OR_GOALS [--watch]
  run-target BARE_REPO STATE QUEUE_OR_GOALS SETTINGS [--watch]
  init REPO_DIR
  status BARE_REPO [STATE] [QUEUE_OR_GOALS] [--json]
  events STATE [--follow] [--kind KIND] [--goal ID] [--limit N] [--pretty]
  story BARE_REPO STATE [QUEUE_OR_GOALS] [--scorecard FILE] [--format md|json] [--write PATH]
  prepare-review BARE_REPO STATE QUEUE_OR_GOALS SETTINGS BASE HEAD
  telemetry STATE [--json]
  improvements STATE [--json]
  pause STATE [--reason TEXT] | resume STATE | drain STATE [--reason TEXT]
  retry STATE ID [--guidance TEXT] | dismiss STATE ID [--reason TEXT]
  approve STATE ID --attempt ATTEMPT --commit SHA [--note TEXT]
  reject STATE ID --attempt ATTEMPT --commit SHA [--reason TEXT]
  hypothesis STATE ID --claim TEXT --baseline TEXT --comparison TEXT --rule TEXT [--replay-study retry-analysis]
  finalize-experiment STATE ID --experiment ID --comparison record:comparisons/NAME.json --observation TEXT --result supported|rejected|inconclusive --decision TEXT --evidence REF... [--verification agent-recorded|independent --verifier REF]
  pull BARE_REPO STATE SETTINGS REMOTE | push BARE_REPO STATE SETTINGS REMOTE
  intake OWNER/REPO ISSUE SETTINGS EDITABLE_PATH...
  doctor [BARE_REPO] [--json]
  guardrails [REPO] [--json]
  eval-reviewer [--baseline FILE] [--json]`;

const operatorFixtures = {
  'markdown-goals': async () => (await import('./native_markdown_goals_check.ts')).validateMarkdownGoalsFixture(),
  steering: async () => (await import('./native_steering_check.ts')).validateSteeringFixture(),
  init: async () => (await import('./native_init_check.ts')).validateInitFixture(),
  actions: async () => (await import('./native_actions_check.ts')).validateActionsFixture(),
  operator: async () => (await import('./native_operator_check.ts')).validateOperatorFixture(),
  integration: async () => (await import('./native_integration_check.ts')).validateIntegrationFixture(),
};

async function checkOperatorFixture(name: keyof typeof operatorFixtures): Promise<number> {
  await operatorFixtures[name]();
  console.log(`PASS TypeScript native ${name}`);
  return 0;
}

export async function checkOperatorFixtures(): Promise<void> {
  for (const name of Object.keys(operatorFixtures) as (keyof typeof operatorFixtures)[]) await checkOperatorFixture(name);
}

async function run(args: readonly string[]): Promise<number> {
  try {
    // main.ts handles run so that each goal gets a launch token; reaching here means an indirect launch.
    void args;
    throw new Error('Queue requires a direct main.ts launch');
  } catch (error) {
    console.error(`Loop failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

async function runTarget(args: readonly string[]): Promise<number> {
  try {
    const { runTargetLoop } = await import('./native_target_loop.ts');
    const run = (signal?: AbortSignal) => runTargetLoop(args[1], args[2], args[3], args[4], signal);
    if (args[5] !== '--watch') return await run();
    const { watchRepository } = await import('./native_loop.ts');
    return await watchRepository(run, args[2]);
  } catch (error) {
    console.error(`Target queue failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

async function status(repository: string): Promise<number> {
  try {
    const { pinGit } = await import('./native_git.ts');
    const { commit } = await pinGit(repository);
    console.log(`main ${commit}`);
    return 0;
  } catch {
    console.error('Status unavailable: invalid or unavailable bare repository');
    return 1;
  }
}

export function dispatch(args: readonly string[]): number | Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === 'help')) {
    console.log(usage);
    return 0;
  }
  if (args.length === 1 && args[0] === '--version') {
    console.log('maxxing-typescript 0.1.0');
    return 0;
  }
  if (args.length === 1 && args[0] === '--fixture-native-planner') {
    return import('./native_planner.ts').then(({ validatePlannerFixture }) => {
      validatePlannerFixture();
      console.log('PASS TypeScriptNativePlanner');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-planner-pass') {
    return import('./native_planner_pass_check.ts').then(({ validatePlannerPassFixture }) => {
      validatePlannerPassFixture();
      console.log('PASS TypeScriptNativePlannerPass');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-loop') {
    return import('./native_loop_check.ts').then(async ({ validateLoopFixture }) => {
      await validateLoopFixture();
      console.log('PASS TypeScriptNativeLoop');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-scheduler') {
    return import('./native_scheduler_check.ts').then(({ validateSchedulerFixture }) => {
      validateSchedulerFixture();
      console.log('PASS TypeScriptNativeScheduler');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-target') {
    return import('./native_target_check.ts').then(({ validateTargetFixture }) => {
      validateTargetFixture();
      console.log('PASS TypeScriptNativeTarget');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-target-gate') {
    return import('./native_target_gate_check.ts').then(async ({ validateTargetGateFixture }) => {
      await validateTargetGateFixture();
      console.log('PASS TypeScriptNativeTargetGate');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-target-git') {
    return import('./native_target_git_check.ts').then(async ({ validateTargetGitFixture }) => {
      await validateTargetGitFixture();
      console.log('PASS TypeScriptNativeTargetGit');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-target-manifest') {
    return import('./native_target_manifest_check.ts').then(({ validateTargetManifestFixture }) => {
      validateTargetManifestFixture();
      console.log('PASS TypeScriptNativeTargetManifest');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-target-queue') {
    return import('./native_target_queue_check.ts').then(async ({ validateTargetQueueFixture }) => {
      await validateTargetQueueFixture();
      console.log('PASS TypeScriptNativeTargetQueue');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-workspace-builder') {
    return import('./native_workspace_builder_check.ts').then(async ({ validateWorkspaceBuilderFixture }) => {
      await validateWorkspaceBuilderFixture();
      console.log('PASS TypeScriptWorkspaceBuilderIsolation');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-rollback') {
    return import('./native_rollback_check.ts').then(async ({ validateRollbackFixture }) => {
      await validateRollbackFixture();
      console.log('PASS TypeScriptRollbackAndReplay');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-watchdog') {
    return import('./native_watchdog_check.ts').then(async ({ validateWatchdogFixture }) => {
      await validateWatchdogFixture();
      console.log('PASS TypeScriptWatchdogCleanupAndStalls');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-resilience') {
    return import('./native_resilience_check.ts').then(async ({ validateResilienceFixture }) => {
      await validateResilienceFixture();
      console.log('PASS TypeScriptResilienceState');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-repair') {
    return import('./native_repair_check.ts').then(async ({ validateRepairFixture }) => {
      await validateRepairFixture();
      console.log('PASS TypeScriptRepairStallAndOscillation');
      return 0;
    });
  }
  if (args.length === 1 && args[0] === '--fixture-native-exchange') {
    return import('./native_exchange_check.ts').then(async ({ validateExchangeFixture }) => {
      await validateExchangeFixture();
      console.log('PASS TypeScriptSafeSyncAndIssueIntake');
      return 0;
    });
  }
  if (args.length === 4 && args[0] === 'run') {
    return run(args);
  }
  if ((args.length === 5 || args.length === 6 && args[5] === '--watch') && args[0] === 'run-target') {
    return runTarget(args);
  }
  const [command, first, second, third, fourth] = args;
  if (args.length === 5 && (command === 'pull' || command === 'push')) {
    return import('./native_remote_sync.ts').then(async ({ syncTarget }) => {
      const result = await syncTarget(command, first, second, third, fourth);
      console.log(`${result.moved ? command : 'already in sync'} ${result.commit}`);
      return 0;
    });
  }
  if (args.length >= 5 && command === 'intake') {
    return import('./native_issue_intake.ts').then(async ({ intakeIssue }) => {
      console.log(JSON.stringify(await intakeIssue(first, second, third, args.slice(4)), null, 2));
      return 0;
    });
  }
  if (args.length === 2 && args[0] === 'status') {
    return status(args[1]);
  }
  if (command === 'doctor') {
    const json = args.includes('--json');
    const rest = args.slice(1).filter(arg => arg !== '--json');
    if (rest.length > 1 || rest.some(arg => arg.startsWith('--'))) {
      console.error(usage);
      return 2;
    }
    return import('./native_doctor.ts').then(({ runDoctor, formatDoctor, formatDoctorJson }) => {
      const result = runDoctor(rest[0]);
      console.log(json ? formatDoctorJson(result) : formatDoctor(result));
      return result.ok ? 0 : 1;
    });
  }
  if (command === 'guardrails') {
    const json = args.includes('--json');
    const rest = args.slice(1).filter(arg => arg !== '--json');
    if (rest.length > 1 || rest.some(arg => arg.startsWith('--'))) {
      console.error(usage);
      return 2;
    }
    return import('./native_guardrails.ts').then(({ runGuardrails, formatGuardrails, formatGuardrailsJson }) => {
      const report = runGuardrails(rest[0]);
      console.log(json ? formatGuardrailsJson(report) : formatGuardrails(report));
      return report.ok ? 0 : 1;
    });
  }
  if (command === 'eval-reviewer') {
    let json = false;
    let baselineFile: string | undefined;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--json' && !json) json = true;
      else if (args[i] === '--baseline' && baselineFile === undefined && i + 1 < args.length && !args[i + 1].startsWith('--')) baselineFile = args[++i];
      else {
        console.error(usage);
        return 2;
      }
    }
    return import('./native_eval_reviewer.ts').then(async mod => {
      let report = mod.evaluateReviewerCorpus(mod.starterReviewerCorpus);
      if (baselineFile !== undefined) {
        try {
          const { readFileSync } = await import('node:fs');
          const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
          if (typeof baseline?.corpusHash !== 'string' || !Number.isInteger(baseline.matched)) throw new Error('invalid baseline');
          report = mod.applyReviewerBaseline(report, baseline);
        } catch {
          console.error(`Invalid baseline file: ${baselineFile}`);
          return 2;
        }
      }
      console.log(json ? mod.formatEvalReportJson(report) : mod.formatEvalReport(report));
      return report.ok ? 0 : 1;
    });
  }
  if (command === 'telemetry') {
    const json = args.includes('--json');
    const rest = args.slice(1).filter(arg => arg !== '--json');
    if (rest.length !== 1 || rest[0].startsWith('--')) {
      console.error(usage);
      return 2;
    }
    return import('./native_telemetry.ts').then(({ buildTelemetry, formatTelemetry, formatTelemetryJson }) => {
      const report = buildTelemetry(rest[0]);
      console.log(json ? formatTelemetryJson(report) : formatTelemetry(report));
      return 0;
    });
  }
  if (command === 'improvements') {
    const json = args.includes('--json');
    const rest = args.slice(1).filter(arg => arg !== '--json');
    if (rest.length !== 1 || rest[0].startsWith('--')) {
      console.error(usage);
      return 2;
    }
    return import('./native_improvements.ts').then(({ findImprovementProposals, formatImprovements, formatImprovementsJson }) => {
      const report = findImprovementProposals(rest[0]);
      console.log(json ? formatImprovementsJson(report) : formatImprovements(report));
      return 0;
    });
  }
  const fixture = command?.match(/^--fixture-native-(.+)$/)?.[1];
  if (args.length === 1 && fixture && Object.hasOwn(operatorFixtures, fixture)) {
    return checkOperatorFixture(fixture as keyof typeof operatorFixtures);
  }
  return import('./native_operator_cli.ts').then(async ({ dispatchOperator }) => {
    const status = await dispatchOperator(command ?? '', args.slice(1));
    if (status !== undefined) return status;
    console.error(usage);
    return 2;
  });
}
