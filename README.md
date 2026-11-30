# Maxxing

Maxxing is a set of reference implementations that complement the [Build a Continuous Software Engine guide](https://thisistheway.to/engine/). Pick a language to see how the guide works in code and get a starting point for building an engine of your own.

Give Maxxing one small change and a way to tell if it worked. It asks a coding agent for a patch, runs checks in isolation, and sends the diff and evidence to a fresh reviewer. If the change also passes a separate health check, Maxxing records it in Git. You can follow what happened from the commit back to the checks and review.

## Try it

Open a terminal at the root of this checkout. You'll need the [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0), Git, and a standard macOS or Linux shell.

```sh
dotnet build implementations/csharp/src/Maxxing
dotnet run --project implementations/csharp/src/Maxxing -- selfcheck
```

Look for `selfcheck passed`. The selfcheck uses temporary repositories and test providers. It exercises a queue landing, a rejected review, and replay after a simulated interruption or a state wipe without setting up an AI account.

Next, [run your first queue](docs/first-queue.md). You'll give Maxxing a one-file change to its own CLI, inspect the landed commit, and rerun the queue to see how it remembers the work.

## Pick an implementation

The v1 handoffs start with C#. Each later implementation is bootstrapped by its predecessor, then proves it can land a verified improvement to its own code. After its v1 proof and any successor handoff, each version waits for @jonmagic to assign a project beyond Maxxing. The [multilingual ambition](AMBITION.md) tracks the handoffs and proof requirements.

| Implementation | Verified milestone |
| --- | --- |
| [C#](implementations/csharp/README.md) | Live self-builds in Maxxing |
| [Swift](implementations/swift/README.md) | Live self-build and replay in the pilot |
| [Ruby](implementations/ruby/README.md) | Live self-build and replay in the pilot |
| [TypeScript](implementations/typescript/README.md) | Plans, repairs, and lands goals on itself and other repositories |
| [Go](implementations/go/README.md) | CLI bootstrapped by TypeScript. Native queue and self-build in progress. |
| Java | Planned |
| Python | Planned |

## Read and contribute

- [Find a component in the code](docs/engine-map.md). Start with one chapter of the engine guide and follow it to the corresponding code in your language. The [full engine specification](https://thisistheway.to/engine/llms-full.txt) includes the interfaces and proof requirements.
- [Follow the guide refresh](docs/guide-refresh.md). See what the updated guide asks each runner to prove and which changes have landed.
- [Keep a repository moving](implementations/typescript/README.md#keep-a-repository-moving). Give the native TypeScript loop a queue or an objective and use `--watch` to keep it working.
- [Watch native runs](dashboard/README.md). A read-only dashboard shows each target's goals and recent landings directly from engine state and Git.
- [Read why Maxxing exists](docs/why.md). It explains the goals behind the design, why there are several languages, and which goals are proven today.
- [Read the ethos](docs/ethos.md). It explains what we mean by working continuously, being approachable, and staying reachable when something fails.
- [Open an issue](https://github.com/jonmagic/maxxing/issues/new) if you have a question or get stuck. Tell us which language you tried, the command you ran, and the output you saw. Questions and fixes to the walkthrough are welcome.

## License

Maxxing and all of its implementations are available under the [ISC License](LICENSE).
