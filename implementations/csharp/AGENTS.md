# C# implementation

- Read [README.md](README.md) for queue usage and the [root guide](../../AGENTS.md) for shared rules.
- Keep C# code in `src/Maxxing/` and goal manifests in `goals/`. Use the .NET 10 standard library by default.
- From the repository root, run `dotnet build implementations/csharp/src/Maxxing` and `dotnet run --project implementations/csharp/src/Maxxing -- selfcheck`.
- Test live routing against a dedicated bare repository with no remotes. Keep fixture inference offline. Live gates use macOS `sandbox-exec`.
- Preserve fresh review, the shared OpenAI reservation ledger, the staged tree, and the Git compare-and-swap boundary.
