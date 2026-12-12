# Maxxing's ethos

We want a software engine that keeps making verified progress and is easy to approach and reach. [Why Maxxing](why.md) explains the goals; this page covers how we work toward them. A new contributor should be able to run a small example, follow the evidence, and ask for help. The engine should keep doing useful work when a provider or another goal is waiting.

## How we work

1. **The engine owns execution.** Agents propose changes and review them. Code controls budgets, timeouts, checks, state transitions, and updates to Git.
2. **Plan for failure and test it.** Exercise stale commits, stuck processes, bad verdicts, and interrupted runs with fixtures. Verify what happens to the target branch.
3. **Keep ready work moving.** A pending human decision or a provider outage should leave other work free to progress. Each goal needs clear rules for stopping and resuming.
4. **Keep the ambition broad and each goal small.** Name the outcome we want, then give each change a concrete check someone else can run.
5. **Save progress outside the agent session.** Persist contracts, receipts, and landing records behind explicit interfaces so a new process can recover the work.
6. **Make evidence easy to reach.** Keep the diff, command output, and verdict close to the commit. Make local status readable when the network is down, and keep requests for human attention bounded.

These are the six [core ethos rules in the engine guide](https://thisistheway.to/engine/#core-ethos) applied to Maxxing. Continuous operation means recovering verified state and resuming work, with a clear stop condition for each ambition. The lead TypeScript engine already does this: it runs continuous `--watch` loops, recovers after crashes, plans new goals on its own, takes operator steering, and serves a live local dashboard. The other implementations are still catching up, and [`AMBITION.md`](../AMBITION.md) tracks that cross-language parity and the work ahead.

## GitHub's Zen

We adopt the [Zen of GitHub](https://primer.github.io/design/guides/introduction/#the-zen-of-github) alongside the engine ethos. Designing for failure and keeping work unblocked are already part of the engine guide. The Zen also gives us practical ways to judge the experience.

- Keep status and evidence available while verification runs. Make a stuck goal and its next action visible.
- Write setup steps and errors for a person seeing them for the first time. Give them a command they can run, the output to expect, and somewhere to ask for help.
- Favor a few useful paths into the project. Use the shared walkthrough and engine map, and keep language-specific setup close to its implementation.
- Exercise the whole workflow before calling it ready. Check success, rejection, and replay with the same care.

If a command or explanation gets in your way, tell us where you got stuck. [Maxxing issues](https://github.com/jonmagic/maxxing/issues).
