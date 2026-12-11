# Why Maxxing

## Why Maxxing exists

Coding agents can write code quickly. The hard part is trusting what reaches a branch. Maxxing shows in working code how deterministic code keeps control of execution, isolation, verification, and Git history while AI models only propose changes and independently review them.

The [engine guide](https://thisistheway.to/engine/) describes this design in prose. Maxxing turns the guide into runnable reference implementations that engineers can read and run offline.

## Why several languages

A pattern proven in only one runtime or repository is a coincidence, not a design. Each implementation is bootstrapped by its predecessor and must land a verified improvement to its own source before handing off. One implementation leads new milestones while the others port proven guarantees. See [the multilingual ambition](../AMBITION.md).

## What each goal protects

| Goal | Why it matters | Proven today | Not yet |
| --- | --- | --- | --- |
| **Safe landings** | Unverified or stale AI output must never move the target branch. | C#, Swift, Ruby, and TypeScript have completed self-hosted v1 engines that land through sandboxed checks, independent review, health checks, and compare-and-swap ref updates. | Go's native queue and self-host are in progress. Java and Python are planned. |
| **Evidence you can follow** | You should be able to see why a commit landed without trusting a chat log. | Commits carry `Goal-Id`, `Contract-Hash`, and `Attempt-Id` trailers with evidence kept behind them. The [first queue walkthrough](first-queue.md) shows how to inspect a result. | Cross-language parity of evidence formats is still being checked, as tracked in [guide-refresh.md](guide-refresh.md). |
| **Recovery** | Crashes and lost state should not cause duplicate or lost work. | Replay is idempotent from Git trailers. TypeScript adds verified rollback and `doctor`. | Authenticated landing records for mixed-trust history, and restart cleanup in C#, remain open. |
| **Bounded work** | Builders, reviewers, and commands must not run forever or spend without limit. | Watchdogs wrap commands and provider calls. TypeScript runs continuous `--watch` loops with bounded repair. | Other languages have not ported the full continuous loop. |
| **Human attention spent well** | People should be asked only when a decision is needed. | TypeScript supports Markdown steering and structured escalations. | Reviewer backtesting against human labels and approved unattended handoff are still in progress. |
| **Understandable interfaces** | Engineers should be able to start, inspect, and own the engine. | A credential-free selfcheck, [first-queue.md](first-queue.md), and the live local [dashboard](../dashboard/README.md) in TypeScript. | Dashboards and steering exist only in the lead implementation. |

## Aspiration and current state

Today the lead TypeScript runner proves continuous `--watch` loops, Markdown steering, `doctor`, rollback, and the live local dashboard. Broader cross-language parity and multi-repository fleet supervision are goals tracked in [guide-refresh.md](guide-refresh.md), not claims.

We prefer narrow proven guarantees over broad claims. If the docs disagree with the code or the selfchecks, trust the code and selfchecks, and please [open a GitHub issue](https://github.com/jonmagic/maxxing/issues/new). See [ethos.md](ethos.md) for how we work day to day.
