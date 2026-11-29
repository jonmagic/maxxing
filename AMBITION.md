# Maxxing ambitions

## Priority 1 · Open source Maxxing

Publish the current Maxxing reference implementations under the [ISC License](LICENSE), with one root license that covers the full project and a brief link in the [README](README.md#license). Verify both from a public view of the repository. Give this goal priority over the next language handoff. The remaining v1s can continue after release.

## Multilingual self-hosting

Build reference implementations that give engineers a starting point for the continuous software engine guide. C# is the seed, followed by Swift, Ruby, TypeScript, Go, Java, and Python. Each successor is bootstrapped by its predecessor. Work happens in a dedicated local repository. Each implementation owns its source and toolchain under `implementations/<language>/`. Add an implementation-level `AGENTS.md` with local build, test, and safety instructions before handoff. Add deeper guides where a subtree has distinct rules.

Each v1 proves self-improvement by running a deterministic selfcheck and landing a real change to its own source through its native entry point. Each live landing needs a bounded contract, an isolated workspace, deterministic gates, an independent reviewer, and a health check before the target ref advances. Git trailers must allow replay to recognize the landing without another model call.

Use the shared OpenAI allowance across handoffs. Prefer OpenAI for builds within that allowance, use GitHub Copilot for overflow and fresh independent review, and leave Claude deferred. Keep review, protected paths, and ref updates under engine control.

After verifying its own landing and replay, each implementation bootstraps an executable successor if there is one. Once its v1 proof and any successor handoff are complete, it waits for Jonathan Hoyt to assign a project beyond Maxxing. Stop advancing when verification fails. Resume from the last verified Git tip after diagnosis.

## Keep running and keep the project reachable

The [ethos](docs/ethos.md) applies to each implementation. Work toward an engine that resumes verified work after interruption, keeps other ready goals moving when one is blocked, and gives engineers local status and evidence even when a provider is down. Each ambition needs observable success criteria and a stop condition.

## Give every implementation a first run

Documentation is a shared goal. Before handoff, a contributor new to the project should be able to use the implementation README to satisfy prerequisites, run a credential-free selfcheck, and reach a runnable queue example with expected output and instructions for finding its evidence. Run the documented commands and verify the replay or failure outcome. Add links from the [engine map](docs/engine-map.md) to the implementation's core components and mark any incomplete guide coverage in plain language.
