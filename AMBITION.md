# Maxxing ambitions

## Open-source release

The Maxxing reference implementations are public under the [ISC License](LICENSE). The [README](README.md#license) and root license were verified from a signed-out view of the [GitHub repository](https://github.com/jonmagic/maxxing). The remaining v1 handoffs can continue.

## Multilingual self-hosting

Build reference implementations that give engineers a starting point for the continuous software engine guide. C# is the seed, followed by Swift, Ruby, TypeScript, Go, Java, and Python. Each successor is bootstrapped by its predecessor. Work happens in a dedicated local repository. Each implementation owns its source and toolchain under `implementations/<language>/`. Add an implementation-level `AGENTS.md` with local build, test, and safety instructions before handoff. Add deeper guides where a subtree has distinct rules.

Each v1 proves self-improvement by running a deterministic selfcheck and landing a real change to its own source through its native entry point. Each live landing needs a bounded contract, an isolated workspace, deterministic gates, an independent reviewer, and a health check before the target ref advances. Git trailers must allow replay to recognize the landing without another model call.

Use the shared OpenAI allowance across handoffs. Prefer OpenAI for builds within that allowance and use GitHub Copilot for overflow and fresh independent review. A goal the Copilot builder cannot finish may escalate to Claude. Keep review, protected paths, and ref updates under engine control.

After verifying its own landing and replay, each implementation bootstraps an executable successor if there is one. Once its v1 proof and any successor handoff are complete, it waits for Jonathan Hoyt to assign a project beyond Maxxing. Stop advancing when verification fails. Resume from the last verified Git tip after diagnosis.

## Lead with one implementation

As of November 29, 2026, TypeScript leads the guide's later milestones: per-repository settings, gates that run a target's own commands, and delivery to a second repository, starting with [thisistheway.to](https://github.com/jonmagic/thisistheway.to) through pull requests. The other implementations finish their current queue work and then port only what TypeScript has proven, from its landed change. This replaces building each guide feature in every language before moving on.

## Apply the findings from the running engine

The [guide refresh campaign](docs/guide-refresh.md) tracks the new implementation goals and the proof each one needs. Runners that have demonstrated native landings and replay can apply the goals to their own source in rotation. Hand a runner an unattended project only after its single-repository proofs pass and Jonathan approves its review baseline and target.

## Keep running and keep the project reachable

The [ethos](docs/ethos.md) applies to each implementation. Work toward an engine that resumes verified work after interruption, keeps other ready goals moving when one is blocked, and gives engineers local status and evidence even when a provider is down. Each ambition needs observable success criteria and a stop condition.

## Give every implementation a first run

Documentation is a shared goal. Before handoff, a contributor new to the project should be able to use the implementation README to satisfy prerequisites, run a credential-free selfcheck, and reach a runnable queue example with expected output and instructions for finding its evidence. Run the documented commands and verify the replay or failure outcome. Add links from the [engine map](docs/engine-map.md) to the implementation's core components and mark any incomplete guide coverage in plain language.
