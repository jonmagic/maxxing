# Multilingual self-hosting

Maxxing should build and verify bounded improvements to its own implementation, then bootstrap the next implementation. The execution order is C#, Swift, Ruby, TypeScript, Go, Java, and Python. Work happens in a dedicated local repository. Each phase owns its source and toolchain under `implementations/<language>/`. Add an implementation-level `AGENTS.md` with local build, test, and safety instructions before handoff. Add deeper guides where a subtree has distinct rules.

A handoff requires the new implementation to run a deterministic selfcheck and land a real change to its own source through its own native entry point. Each live landing needs a bounded contract, an isolated workspace, deterministic gates, an independent reviewer, and a health check before the target ref advances. Git trailers must allow replay to recognize the landing without another model call.

Use the shared OpenAI allowance across handoffs. Prefer OpenAI for builds within that allowance, use GitHub Copilot for overflow and fresh independent review, and leave Claude deferred. Keep review, protected paths, and ref updates under engine control.

Start the next language after the current phase has verified its own landing and bootstrapped an executable successor. Stop advancing when verification fails. Resume from the last verified Git tip after diagnosis.
