# Maxxing Agent Guide

Build a continuous software engine that turns bounded goal contracts into independently verified Git changes.

- Read the root README and the implementation README. Keep implementation code and build artifacts within `implementations/<language>/`. Keep cross-language behavior and shared fixtures at the root.
- Check `git status --short` before editing and preserve existing user changes.
- Use the architecture spec linked from the root README. Verify repository behavior directly before reporting results. Use one independent reviewer for high-stakes or ambiguous changes when authorized.
- Keep the first-run instructions and engine map current when CLI commands, prerequisites, or implementation coverage change. Verify the documented commands before handoff.
- Keep fixture side effects inside disposable repositories. Treat credentials, user checkouts, and remote refs as separate boundaries when adding integrations.
- From the root, validate C# with `dotnet build implementations/csharp/src/Maxxing` and `dotnet run --project implementations/csharp/src/Maxxing -- selfcheck`.
- Provide duration estimates only on request.
