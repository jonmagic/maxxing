# Maxxing ambitions

## Current priority

Develop and test only the TypeScript engine and its supporting tools. Focus on continuous progress, reliable recovery and independently verified changes. Keep all other implementations, ports and handoffs paused until the maintainer explicitly reopens them. A passing TypeScript check alone does not restart the multilingual roadmap.

## Open-source release

The Maxxing reference implementations are public under the [ISC License](LICENSE). The [README](README.md#license) and root license were verified from a signed-out view of the [GitHub repository](https://github.com/jonmagic/maxxing).

## Multilingual self-hosting (paused)

Build reference implementations that give engineers a starting point for the continuous software engine guide. C# is the seed, followed by Swift, Ruby, TypeScript, Go, Java, and Python. Each successor is bootstrapped by its predecessor. Work happens in a dedicated local repository. Each implementation owns its source and toolchain under `implementations/<language>/`. Add an implementation-level `AGENTS.md` with local build, test, and safety instructions before handoff. Add deeper guides where a subtree has distinct rules.

Each v1 proves self-improvement by running a deterministic selfcheck and landing a real change to its own source through its native entry point. Each live landing needs a bounded contract, an isolated workspace, deterministic gates, an independent reviewer, and a health check before the target ref advances. Git trailers must allow replay to recognize the landing without another model call.

Use the shared OpenAI allowance across handoffs. Prefer OpenAI for builds within that allowance and use GitHub Copilot for overflow and fresh independent review. A goal the Copilot builder cannot finish may escalate to Claude. Keep review, protected paths, and ref updates under engine control.

After verifying its own landing and replay, each implementation bootstraps an executable successor if there is one. Once its v1 proof and any successor handoff are complete, it waits for Jonathan Hoyt to assign a project beyond Maxxing. Stop advancing when verification fails. Resume from the last verified Git tip after diagnosis.

## Port backlog (paused)

TypeScript runs its own queue and external targets. The deferred port sequence covers workspace builders, verified rollback and replay, watchdog and repair guards, and explicit Git sync and issue intake.

When work resumes, port the capabilities in that order. Each port needs a sandboxed tool-driven landing and protected-path rejection, an exact engine rollback and plain human revert after state loss, a hung grandchild and A→B→A fault, and an offline fast-forward/divergence and intake proof before it can take unattended targets.

| Port goal | Starting point |
| --- | --- |
| C#: port target lifecycle and fault checks | Extend the [verified landing and recovery path](implementations/csharp/README.md). |
| Swift: port target lifecycle and fault checks | Build from the [native queue and process cleanup checks](implementations/swift/README.md). |
| Ruby: port target lifecycle and fault checks | Build from the [native queue and state-loss replay checks](implementations/ruby/README.md). |
| Go: port target lifecycle and fault checks | Finish the [native queue landing and replay](implementations/go/README.md) first, then port the verified behavior. |

## Apply the findings from the running engine

The [guide refresh](docs/guide-refresh.md) tracks the new implementation goals and the proof each one needs. Apply the goals to TypeScript only. Hand a runner an unattended project only after its single-repository proofs pass and @jonmagic approves its review baseline and target.

## Keep running and keep the project reachable

The [ethos](docs/ethos.md) applies to each implementation. Work toward an engine that resumes verified work after interruption, keeps other ready goals moving when one is blocked, and gives engineers local status and evidence even when a provider is down. Each ambition needs observable success criteria and a stop condition.

## Keep the TypeScript first run current

Documentation is a shared goal. Before handoff, a contributor new to the project should be able to use the implementation README to satisfy prerequisites, run a credential-free selfcheck, and reach a runnable queue example with expected output and instructions for finding its evidence. Run the documented commands and verify the replay or failure outcome. Add links from the [engine map](docs/engine-map.md) to the implementation's core components and mark any incomplete guide coverage in plain language.
