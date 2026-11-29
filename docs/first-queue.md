# Run your first queue

We'll use Maxxing to add an `about` command to its C# CLI. One file is editable and the expected output is a single line. Follow the [short selfcheck in the README](../README.md#try-it) first if you want to see a run without provider credentials.

For the live walkthrough, use macOS with `sandbox-exec`, Git, the .NET 10 SDK, and an authenticated GitHub Copilot CLI on your PATH. The [example manifest](../implementations/csharp/goals/first-queue.json) has an OpenAI allowance of zero and uses distinct Copilot models for building and review. If your account offers different models, copy the manifest and choose two distinct ones available to you. See the [C# provider setup](../implementations/csharp/README.md#live-queues).

If `copilot --version` fails or you haven't signed in yet, follow [GitHub's Copilot CLI setup guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli).

## 1. Copy the seed into a local target

From this checkout's root, create a separate bare Git repository. A bare repository holds commits and branches without a working folder. The command copies the committed `main` branch, and Maxxing will update only the copy.

```sh
umask 077
demo="$(mktemp -d "${TMPDIR:-/tmp}/maxxing-first.XXXXXX")"
target="$demo/engine.git"
state="$demo/state"
git clone --bare --no-local --single-branch --branch main --template='' . "$target"
git -C "$target" remote remove origin
git -C "$target" config user.name Maxxing
git -C "$target" config user.email maxxing@example.invalid
```

## 2. Run the goal

The manifest tells Maxxing what to change, which source the builder may edit or read, and what the resulting command must print. `id` identifies the goal and `ambitionId` groups it with related work. Each check lists arguments for `dotnet` and the expected stdout. This goal checks `about` and the existing `--version` command. [Goal contracts in the engine guide](https://thisistheway.to/engine/state-and-contracts#goal-contracts).

```sh
dotnet run --project implementations/csharp/src/Maxxing -- run-queue \
  "$target" "$state" implementations/csharp/goals/first-queue.json
```

A successful change prints `goal first-cli-about landed` and a commit ID. If the queue stops, read the failure and the attempt files before rerunning it. A failed gate, rejected review, or failed health check leaves this goal off the target branch. [Verification and transactional landing in the engine guide](https://thisistheway.to/engine/verification-and-landing).

## 3. Read the evidence and replay

```sh
git -C "$target" show --stat main
git -C "$target" log -1 --format='%h %s%n%b' main
attempt="$(git -C "$target" show -s --format='%(trailers:key=Attempt-Id,valueonly)' main)"
ls "$state/evidence/$attempt"
```

The commit's `Attempt-Id` leads to `candidate.diff`, `gate.json`, `review.json`, and `health.json`. The other commit trailers tie the landing back to the exact goal contract. [Evidence and the ledger in the engine guide](https://thisistheway.to/engine/state-and-contracts#evidence-and-ledger).

In the same shell, run the queue again. It should report `already-landed` and leave the same commit at `main`.

```sh
before="$(git -C "$target" rev-parse main)"
dotnet run --project implementations/csharp/src/Maxxing -- run-queue \
  "$target" "$state" implementations/csharp/goals/first-queue.json
test "$before" = "$(git -C "$target" rev-parse main)"
```

To try your own goal, copy the manifest and change the ID, the requested change, and the expected output together. Start with one file you understand and a check you can predict. The [engine map](engine-map.md) shows where Maxxing reads the contract and what happens after that.
