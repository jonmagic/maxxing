# C# implementation

Requires the [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0), Git, and the standard macOS or Linux `cmp` command. Run from the repository root.

```sh
dotnet --version
dotnet build implementations/csharp/src/Maxxing
dotnet run --project implementations/csharp/src/Maxxing -- selfcheck
```

The SDK contains the C# compiler, build tooling, and runtime. The project file targets `net10.0` and has no NuGet dependencies.

## Landing proof

`selfcheck` creates temporary Git repositories and runs a fixture builder in a detached worktree. It checks the candidate with a real command, gives a separate reviewer fixture the contract, diff, and gate output, then rebases and checks the resulting commit before updating the target ref. The Git update uses compare-and-swap with the verified base tip.

The check covers a successful rebase, recovery from Git commit trailers after deleting local evidence, deterministic gate failure, negative and malformed reviewer verdicts, a failed health check, and a concurrent ref update. It removes the fixtures after success and prints their location on failure. The command takes no repository path and uses no model credentials.

The first slice exercises the landing path. A persistent scheduler, leases and fencing, live agent integration, production process supervision, and the full adversarial proof matrix are future work.
