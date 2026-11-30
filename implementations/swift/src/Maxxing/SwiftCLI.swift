import func MaxxingRuntime.runStandaloneSelfcheck
import func MaxxingRuntime.runtimeIsHelpAlias
import func MaxxingRuntime.runtimeRunAction
import func MaxxingRuntime.runtimeRunQueue
import func MaxxingRuntime.runtimeRunStatus
import func MaxxingRuntime.runtimeVersion

func runSwiftCli() {
    Dispatch.run(version: runtimeVersion, isAlias: runtimeIsHelpAlias,
                 selfcheck: runStandaloneSelfcheck, queue: runtimeRunQueue, status: runtimeRunStatus,
                 action: runtimeRunAction)
}
