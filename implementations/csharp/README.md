# C# implementation

Start with the selfcheck below, then follow the [first queue walkthrough](../../docs/first-queue.md) to land and replay a small C# change. The [engine map](../../docs/engine-map.md) links the C# code to the guide.

Requires the [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0), Git, and the standard macOS or Linux `cmp` command. Run from the repository root.

```sh
dotnet build implementations/csharp/src/Maxxing
dotnet run --project implementations/csharp/src/Maxxing -- selfcheck
```

`selfcheck` uses disposable Git repositories and fixture providers. The queue fixture loads a manifest, applies a proposed edit, and runs real Git and content checks. Look for `PASS QueueLand`, `PASS QueueIncompleteReview`, `PASS QueueInterruptedAfterAdvance`, and `PASS QueueWipedState`. Those cases cover a single landing, rejection before health, and replay without new inference after a simulated interruption or a complete state wipe. The selfcheck also covers failed gates, failed health checks, concurrent ref updates, and inference routing. It uses no model credentials.

On macOS, you can also kill a disposable queue immediately after Git advances its ref and verify the restart.

```sh
sh implementations/csharp/verify-recovery.sh
```

Look for `PASS CSharpQueueAbruptRefAdvanceReplay`. The fixture providers use no credentials. The command reports whether an abandoned worktree was present after replay and removes its temporary test repositories on success.

## Live queues

Live execution uses macOS `sandbox-exec`, an installed .NET SDK, and an authenticated `copilot` CLI on PATH. When the manifest gives OpenAI a positive allowance, C# also uses the authenticated `codex` CLI for those builds. Codex uses its existing login. Copilot starts with an empty session configuration and uses its Keychain login or `COPILOT_GITHUB_TOKEN` from the environment. Model IDs and reasoning effort come from the queue.

The [first queue walkthrough](../../docs/first-queue.md) shows how to initialize a dedicated local target from committed source. To run another goal, pass the absolute path to your target, the state directory, and the manifest.

```sh
dotnet run --project implementations/csharp/src/Maxxing -- run-queue BARE_TARGET STATE_DIRECTORY QUEUE_JSON
```

Replace the three placeholders with your paths. The [campaign's self-build queue](goals/self-host.json) records how the version and help commands were built. On current source, start with the first-queue example to exercise a new change. The queue file controls which source is sent to the configured providers.

Maxxing sends the listed source and tracked ancestor `AGENTS.md` guides to a fresh builder session and applies small, exact edits in the goal's allowlist. It gates the staged tree with a build, `selfcheck`, and the goal's checks in an isolated temporary tree with network access denied. The built program and source snapshot are read-only during checks. A fresh Copilot reviewer receives the contract, the exact diff, and gate output. An invalid or negative verdict blocks landing. A separate health run gates the committed tree before Maxxing advances `refs/heads/main` with compare-and-swap. If the base changes, run the queue again to build and review against the new tip.

Run the same queue again to pick up unlanded goals. The process stops at the first failed goal and recognizes completed contracts from Git trailers. Preserve the state directory for its queue lock, rolling allowance, routing log, and attempt evidence. The OpenAI call allowance reserves one call before each Codex build, including failed calls, in a rolling 24-hour window. If the allowance is exhausted or the provider fails, Copilot builds. Reviews always use a model distinct from both builders. The allowance bounds Maxxing's CLI calls, and does not represent the provider's token balance. Claude is deferred.

Live execution currently handles small, explicit C# goals in a finite queue against a dedicated bare repository. The model receives only the specified context and proposes file edits. The engine owns command execution. Planner-driven goal intake, cross-machine scheduling, automatic restart, and the complete adversarial proof matrix remain future work.

## Check the local target

Use `status` with a bare repository from a queue run. It prints `main` followed by the full commit ID. It works without provider credentials and leaves the repository unchanged. This command requires Git 2.45 or later. [Git release notes](https://raw.githubusercontent.com/git/git/v2.45.0/Documentation/RelNotes/2.45.0.txt)

```sh
dotnet run --project implementations/csharp/src/Maxxing -- status "$target"
```

Set `target` to the path of your bare repository, or use the shell variable from the [first queue walkthrough](../../docs/first-queue.md).
