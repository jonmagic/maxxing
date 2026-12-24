# Maxxing Agent Guide

Build a continuous software engine that turns bounded goal contracts into independently verified Git changes.

- Work only on the TypeScript implementation and its supporting dashboard, docs and fixtures. Do not plan, build, test, port or modify any other MAXXING implementation, including C#, until the maintainer explicitly resumes that work. This applies to MAXXING itself. Keep each external target’s own required checks.
- Read the root README and [TypeScript README](implementations/typescript/README.md). Keep engine source and build artifacts under `implementations/typescript/`. Keep shared behavior and fixtures at the root.
- Check `git status --short` before editing and preserve existing user changes.
- Use the architecture spec linked from the root README. Verify repository behavior directly before reporting results. Use one independent reviewer for high-stakes or ambiguous changes when authorized.
- Keep the first-run instructions and engine map current when CLI commands, prerequisites, or implementation coverage change. Verify the documented commands before handoff.
- Keep fixture side effects inside disposable repositories. Treat credentials, user checkouts, and remote refs as separate boundaries when adding integrations.
- Validate TypeScript changes with the relevant focused checks in the TypeScript README. For full engine validation, run `node --no-addons implementations/typescript/src/Maxxing/main.ts selfcheck` from the root.
- Provide duration estimates only on request.
