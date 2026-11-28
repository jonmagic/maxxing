# C# implementation

Requires the [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0), Git, and the standard macOS or Linux `cmp` command. Run from the repository root.

```sh
dotnet build implementations/csharp/src/Maxxing
dotnet run --project implementations/csharp/src/Maxxing -- selfcheck
```

`selfcheck` uses disposable Git repositories and fixture providers. It exercises rebase, provenance recovery, failed gates and health checks, negative and malformed reviewer verdicts, a concurrent ref update, and inference budget and fallback behavior. It uses no model credentials.

## Run a self-build queue

Live execution uses macOS `sandbox-exec`, an installed .NET SDK, and authenticated `codex` and `copilot` CLIs on PATH. Codex uses its existing login. Copilot starts with an empty session configuration and uses its Keychain login or `COPILOT_GITHUB_TOKEN` from the environment. Model IDs and reasoning effort come from the queue.

Once the engine source is committed, initialize a dedicated local target from the project root:

```sh
umask 077
maxxing_home="$PWD/implementations/csharp/.maxxing"
mkdir -p "$maxxing_home"
git clone --bare --no-local . "$maxxing_home/engine.git"
git -C "$maxxing_home/engine.git" remote remove origin
git -C "$maxxing_home/engine.git" config user.name Maxxing
git -C "$maxxing_home/engine.git" config user.email maxxing@example.invalid
```

For an existing target, run the queue directly:

```sh
maxxing_home="$PWD/implementations/csharp/.maxxing"
dotnet run --project implementations/csharp/src/Maxxing -- run-queue \
  "$maxxing_home/engine.git" "$maxxing_home/state" \
  implementations/csharp/goals/self-host.json
git -C "$maxxing_home/engine.git" log -3 --format=fuller main
```

The [example queue](goals/self-host.json) has two ordered C# CLI goals. To supply more work, create a queue JSON with unique goal IDs. For each goal specify its body, the source files it may edit, optional read-only context files, and deterministic checks. The checks take arguments for the sandboxed `dotnet` executable and require exit zero and exact stdout apart from trailing newlines. The queue file controls which source is sent to the configured providers. Keep the queue and target under operator control.

Maxxing sends the listed source and tracked ancestor `AGENTS.md` guides to a fresh builder session and applies small, exact edits in the goal's allowlist. It gates the staged tree with a build, `selfcheck`, and the goal's checks in an isolated temporary tree with network access denied. The built program and source snapshot are read-only during checks. A fresh Copilot reviewer receives the contract, the exact diff, and gate output. An invalid or negative verdict blocks landing. A separate health run gates the committed tree before Maxxing advances `refs/heads/main` with compare-and-swap. If the base changes, run the queue again to build and review against the new tip.

Run the same queue again to pick up unlanded goals. The process stops at the first failed goal and recognizes completed contracts from Git trailers. Preserve the state directory for its queue lock, rolling allowance, routing log, and attempt evidence. The OpenAI call allowance reserves one call before each Codex build, including failed calls, in a rolling 24-hour window. If the allowance is exhausted or the provider fails, Copilot builds. Reviews always use a model distinct from both builders. The allowance bounds Maxxing's CLI calls, and does not represent the provider's token balance. Claude is deferred.

Live execution currently handles small, explicit C# goals in a finite queue against a dedicated bare repository. The model receives only the specified context and proposes file edits. The engine owns command execution. Planner-driven goal intake, cross-machine scheduling, automatic restart, and the complete adversarial proof matrix remain future work.
