# Run your first queue

This page lands one small change with the lead TypeScript engine, then shows how to read its evidence and replay it. The [original C# walkthrough](#c-walkthrough) is kept below. Run the [offline selfcheck in the README](../README.md#1-run-the-offline-selfcheck) first if you want to see a run without provider credentials.

## TypeScript walkthrough

You need macOS with Homebrew Node 26, Git, `sandbox-exec`, `hdiutil`, and an authenticated GitHub Copilot CLI on your PATH. Run every command from the root of this checkout. If a version manager shadows Homebrew's Node, use `/opt/homebrew/bin/node`. The [TypeScript README](../implementations/typescript/README.md) documents each command in full.

### 1. Initialize `.maxxing/` and write one goal

`init` scaffolds steering files, a `goals/` folder, and a private ignored `state/` folder without replacing existing files. Here it runs in a scratch directory so your checkout stays untouched.

```sh
umask 077
demo="$(mktemp -d "${TMPDIR:-/tmp}/maxxing-ts-first.XXXXXX")"
demo="$(cd "$demo" && pwd -P)"
main="node --no-addons $PWD/implementations/typescript/src/Maxxing/main.ts"
mkdir "$demo/repo"
$main init "$demo/repo"
rm -f "$demo"/repo/.maxxing/goals/example-*.md
cat > "$demo/repo/.maxxing/goals/first-goal.md" <<'EOF'
---
id: first-goal
title: Add a first-goal note to the README
paths: [README.md]
---
Add one line to README.md that contains the exact text "Maxxing first goal".
EOF
```

Edit `.maxxing/ambition.md` in `$demo/repo` when you want the planner to know your wider outcome. The goal's `paths` limit what the builder may edit.

### 2. Create a dedicated bare target

A bare repository holds commits and branches without a working folder. Disabling automatic maintenance for the fetch keeps `objects/info` empty, which the engine requires.

```sh
target="$demo/target.git"
state="$demo/state"
git init --bare --template='' --initial-branch=main "$target"
git --git-dir="$target" -c maintenance.auto=false \
  fetch --no-tags --no-write-fetch-head "$PWD" refs/heads/main:refs/heads/main
```

For `run-target`, a settings file outside the target names the editable and protected paths and the check and health commands. Checks run in a sandbox with the network denied.

```sh
cat > "$demo/settings.json" <<'EOF'
{
  "branch": "main",
  "editable": ["README.md"],
  "protected": [".maxxing/**"],
  "checks": [["/usr/bin/grep", "-q", "Maxxing first goal", "README.md"]],
  "health": [["/bin/test", "-f", "README.md"]],
  "landing": "local"
}
EOF
```

### 3. Check your machine

`doctor` checks Node, `sandbox-exec`, `git`, the provider CLIs, and the target's layout. It exits 1 if any check fails.

```sh
$main doctor "$target"
```

### 4. Run the goal

`run-target` reads your goal, asks the builder for an edit, runs the settings' checks in a sandbox, gets an independent review, runs a fresh health check, and advances `main` by compare-and-swap. Without `--watch` it runs the available work and stops. Add `--watch` later to keep the loop running. `run-queue` takes the same goals folder if you would rather land into a copy of this repository.

```sh
$main run-target "$target" "$state" "$demo/repo/.maxxing/goals" "$demo/settings.json"
```

If the goal parks, read `$state/escalations/first-goal.md` and the attempt files before retrying with `$main retry "$state" first-goal`.

### 5. Read the evidence

```sh
git --git-dir="$target" show --stat main
git --git-dir="$target" log -1 --format='%h %s%n%b' main
attempt="$(git --git-dir="$target" show -s --format='%(trailers:key=Attempt-Id,valueonly)' main | head -n 1)"
ls "$state/evidence/$attempt"
```

The commit carries `Goal-Id`, `Contract-Hash`, and `Attempt-Id` trailers. Only these trailers establish a landing. The `Attempt-Id` leads to the private evidence for that attempt, including the candidate diff and the gate, review, and health results. Keep the state directory private.

### 6. Inspect status and the story

```sh
$main status "$target" "$state" "$demo/repo/.maxxing/goals"
$main story "$target" "$state" "$demo/repo/.maxxing/goals"
```

`status` shows the current `main`, goals, and any active attempt. `story` prints the landing timeline, failures, and hill progress. To watch it in a browser, run `node --disable-warning=ExperimentalWarning dashboard/server.ts --target "$target" "$state" "$demo/repo/.maxxing/goals"` and open `http://127.0.0.1:6299/`.

### 7. Replay

Run the same command again. The goal reads as `already-landed` from the commit trailers, and `main` doesn't move.

```sh
before="$(git --git-dir="$target" rev-parse main)"
$main run-target "$target" "$state" "$demo/repo/.maxxing/goals" "$demo/settings.json"
test "$before" = "$(git --git-dir="$target" rev-parse main)"
```

To try your own goal, add another Markdown file under `.maxxing/goals/` with its own ID, a narrow `paths` list, and a check you can predict. The [engine map](engine-map.md) shows where each step lives in the code.

## C# walkthrough

We'll use Maxxing to add an `about` command to its C# CLI. One file is editable and the expected output is a single line.

For the live C# walkthrough, use macOS with `sandbox-exec`, Git, the .NET 10 SDK, and an authenticated GitHub Copilot CLI on your PATH. The [example manifest](../implementations/csharp/goals/first-queue.json) has an OpenAI allowance of zero and uses distinct Copilot models for building and review. If your account offers different models, copy the manifest and choose two distinct ones available to you. See the [C# provider setup](../implementations/csharp/README.md#live-queues).

If `copilot --version` fails or you haven't signed in yet, follow [GitHub's Copilot CLI setup guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli).

### 1. Copy the seed into a local target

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

### 2. Run the goal

The manifest tells Maxxing what to change, which source the builder may edit or read, and what the resulting command must print. `id` identifies the goal and `ambitionId` groups it with related work. Each check lists arguments for `dotnet` and the expected stdout. This goal checks `about` and the existing `--version` command. [Goal contracts in the engine guide](https://thisistheway.to/engine/state-and-contracts#goal-contracts).

```sh
dotnet run --project implementations/csharp/src/Maxxing -- run-queue \
  "$target" "$state" implementations/csharp/goals/first-queue.json
```

A successful change prints `goal first-cli-about landed` and a commit ID. If the queue stops, read the failure and the attempt files before rerunning it. A failed gate, rejected review, or failed health check leaves this goal off the target branch. [Verification and transactional landing in the engine guide](https://thisistheway.to/engine/verification-and-landing).

### 3. Read the evidence and replay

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
