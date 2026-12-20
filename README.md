# MAXXING

**A local-first autonomous software engine that lands verified commits, not unreviewed AI output.** Deterministic code owns execution, isolation, verification, and Git history. AI models only propose changes and independently review them.

Maxxing is also a set of reference implementations that complement the [Build a Continuous Software Engine guide](https://thisistheway.to/engine/). Pick a language to see how the guide works in code and get a starting point for building an engine of your own.

![How Maxxing turns goals into verified commits](docs/diagrams/overview.svg)

## How it works in 30 seconds

1. **Describe.** Write your ambition, hills, and goals as Markdown in `.maxxing/`.
2. **Build.** Each goal is built in an isolated snapshot of a dedicated Git target, with watchdogs on every command and provider call.
3. **Verify.** Network-denied sandboxed checks run first, then a fresh independent reviewer judges the diff without seeing the builder's conversation.
4. **Land.** A fresh health check passes, then the ref advances atomically by compare-and-swap with `Goal-Id`, `Contract-Hash`, and `Attempt-Id` trailers and private evidence behind the commit.
5. **Recover.** Failures get bounded repair, verified rollback, or a structured escalation, replay is idempotent, and the live local dashboard shows it all.

## What keeps it moving?

[Follow the operating loops](docs/operating-loops.md) from feedback and opportunity discovery through scheduling, repair, verification and GitHub. In the running portfolio, the worker checks for ready work continuously. A separate supervisor revisits every project every 30 minutes. The [MAXXING machine view](dashboard/README.md#maxxing-machine-view) shows where work is moving, what is waiting and when to ask the agent for help.

## Quickstart (TypeScript)

The flagship engine is TypeScript. It needs macOS with Homebrew Node 26, Git, `sandbox-exec`, and `hdiutil`. Run everything from the root of this checkout.

### 1. Run the offline selfcheck

No AI accounts or API keys are required.

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts selfcheck
```

If a version manager shadows Homebrew's Node, use `/opt/homebrew/bin/node` instead of `node`. Look for `selfcheck passed`. The selfcheck uses temporary Git repositories and fixture providers to land changes through the real queue, reject malformed and negative reviews, and replay after an abrupt shutdown or a state wipe.

### 2. Run it on your own repository

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts init REPO_DIR
```

`init` creates `.maxxing/` in `REPO_DIR` without replacing existing files. Edit `.maxxing/ambition.md` and add goals as `.maxxing/goals/*.md`. Then check your machine and keep the loop running against a dedicated bare target, a private state directory, and your goals directory (see the [TypeScript README](implementations/typescript/README.md#work-on-another-repository) for the settings file).

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts doctor
node --no-addons implementations/typescript/src/Maxxing/main.ts run-target BARE_TARGET STATE_DIRECTORY REPO_DIR/.maxxing/goals SETTINGS_JSON --watch
```

### 3. Watch it live

The zero-dependency dashboard reads engine state and Git directly.

```sh
node --disable-warning=ExperimentalWarning dashboard/server.ts --target BARE_TARGET STATE_DIRECTORY REPO_DIR/.maxxing/goals
```

Open `http://127.0.0.1:6299/`. It is read-only unless you enable steering flags.

After a local run, [prepare a review draft](implementations/typescript/README.md#prepare-a-local-review-draft) for a specific base and head. This checks the reviewed changes against Git and private evidence without publishing anything.

Next, [run your first queue](docs/first-queue.md) for a step-by-step walkthrough that lands a one-file change and shows how Maxxing remembers the work.

## Implementations

The v1 handoffs start with C#. Each later implementation is bootstrapped by its predecessor, then proves it can land a verified improvement to its own code. The [multilingual ambition](AMBITION.md) tracks the handoffs and proof requirements.

| Implementation | Status | Start here |
| --- | --- | --- |
| [TypeScript](implementations/typescript/README.md) (lead) | Continuous `--watch` loop, Markdown steering, live dashboard, workspace builder, `doctor`, sync and intake, and rollback | `node --no-addons implementations/typescript/src/Maxxing/main.ts selfcheck` |
| [C#](implementations/csharp/README.md) | Completed self-hosted v1 engine | `dotnet run --project implementations/csharp/src/Maxxing -- selfcheck` |
| [Swift](implementations/swift/README.md) | Completed self-hosted v1 engine | See the [Swift README](implementations/swift/README.md) |
| [Ruby](implementations/ruby/README.md) | Completed self-hosted v1 engine | See the [Ruby README](implementations/ruby/README.md) |
| [Go](implementations/go/README.md) | Native finite queue, verified self-landing and replay after state loss | See the [Go README](implementations/go/README.md) |
| Java | Planned | |
| Python | Planned | |

## Dig deeper

| Document | What you'll find |
| --- | --- |
| [First queue walkthrough](docs/first-queue.md) | Land a one-file change, inspect the commit, and rerun to see replay |
| [Engine map](docs/engine-map.md) | Each chapter of the engine guide mapped to code in your language |
| [Why Maxxing](docs/why.md) | Why the engine exists, why it spans several languages, and what each goal protects |
| [Ethos](docs/ethos.md) | What working continuously, being approachable, and staying reachable mean |
| [Guide refresh](docs/guide-refresh.md) | What the updated guide asks each runner to prove and what has landed |
| [TypeScript implementation](implementations/typescript/README.md) | Queues, `--watch`, steering, targets, sync, and rollback |
| [Dashboard](dashboard/README.md) | The live local dashboard and its opt-in steering |
| [Ambition](AMBITION.md) | The multilingual handoffs and proof requirements |
| [Engine guide](https://thisistheway.to/engine/) | The external guide these implementations accompany |

Questions or stuck? [Open an issue](https://github.com/jonmagic/maxxing/issues/new) with the language, the command you ran, and the output you saw.

## License

Maxxing and all of its implementations are available under the [ISC License](LICENSE).
