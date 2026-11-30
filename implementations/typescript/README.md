# TypeScript implementation

Run the entry point from the repository root on Apple Silicon macOS with Xcode Command Line Tools, Homebrew Node 26, `sandbox-exec`, and `hdiutil`.

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts selfcheck
```

If a version manager shadows Homebrew's Node, use `/opt/homebrew/bin/node` explicitly. The native gate checks the running executable's physical Homebrew path.

Look for `selfcheck passed`. The selfcheck uses temporary Git repositories and local fixture providers, so it needs no AI account. It lands a CLI change and deletes an obsolete source file through the real queue, confirms that malformed and negative reviews leave `main` in place, and replays after an abrupt shutdown and after removing local state. It also checks oversized rejection feedback, a successful reviewer retry, and stalled-repair parking. The queue's nested health check runs only the small Git fixture inside its sandbox.

Run the syntax verifier below when changing TypeScript source.

```sh
node --no-addons --experimental-vm-modules --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { stripTypeScriptTypes } from "node:module";
  import { TextDecoder } from "node:util";
  import { SourceTextModule } from "node:vm";
  const source = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(0));
  new SourceTextModule(stripTypeScriptTypes(source, { mode: "strip" }));
' < implementations/typescript/src/Maxxing/main.ts
```

For live queues, use a dedicated local bare repository with committed TypeScript source, a single `main` branch, and empty hook and info directories. Use `--template=''` when creating the target. The native adapters use Homebrew Node and the macOS `lockf` utility. Make the provider CLIs for the selected routes available on PATH with their logins.

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts run-queue BARE_TARGET STATE_DIRECTORY QUEUE_JSON
```

Replace the three placeholders with your paths. Builders are chosen per attempt. A first attempt uses `openAiBuilder` while `openAiCallsPerDay` has allowance left, and `copilotBuilder` after that. The retry after a rejected candidate uses `copilotBuilder`, or `claudeBuilder` when the manifest sets one (`{ "provider": "claude", "model": "...", "effort": "..." }`, run through `claude -p` with tools, sessions, settings, and MCP turned off). If the Claude call fails, the retry falls back to Copilot. `copilotReviewer` reviews every candidate. For the basic queue and evidence workflow, follow the [first queue walkthrough](../../docs/first-queue.md). Use the [engine map](../../docs/engine-map.md) to find the TypeScript adapters and the [TypeScript agent guide](AGENTS.md) for source layout and fixture boundaries.

## Keep a repository moving

`run` works through a queue on its own. Each step reads which goals already landed from the commit trailers, asks a pure scheduler for the next action, and runs one goal through the normal queue with a builder, sandboxed checks, a distinct reviewer, a health check, and compare-and-swap. A goal that fails is skipped for the rest of the run so unrelated goals keep moving, and a goal can wait on others with `dependsOn`.

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts run BARE_TARGET STATE_DIRECTORY QUEUE_JSON
```

It prints one line when it stops, such as `wait idle new-goal`, and exits 0 only when every goal has landed. Running it again does no new work for goals that already landed. Set `"retryFailedCandidate": true` to let a second builder attempt use the previous check failure or review rejection. Each candidate must pass the same checks, review, and fresh health check.

Patch builders return `{"edits":[{"path":"...","old":"exact unique text","new":"replacement text"}]}`. Use `"old":null` to create a file, or `{"path":"...","delete":true}` to delete an existing file. A deletion cannot share a path with another edit, and it must pass the same editable-file and protected-path guards as a replacement. Checks and health run against the resulting tree with deleted files absent; the reviewer sees the deletion in the diff.

Valid rejection reasons are kept below 1024 UTF-8 bytes, with `[truncated]` marking a shortened reason. A long rejection is still a rejection and feeds the builder's repair round; oversized approval reasons remain invalid. Genuinely malformed output gets one fresh call to the same independent reviewer on the same candidate, even without builder retries enabled; Maxxing keeps both `review.json` and `review-retry.json`. A second malformed reply fails closed without a landing. The first review retains its 72,000-byte request limit; the retry adds a format reminder only when it fits, otherwise reusing the original request. Check diagnostics use bounded decoded stdout/stderr tails in repair prompts; `gate.json` retains the original base64-encoded streams.

When the manifest has an `objective` and the queue drains, `run` asks the planner for up to two new goals. Start with `"goals": []` if the planner should write the first contract. It sees the TypeScript source paths it may edit, example checks, recent landings, and failed goals with their reasons. A proposal is admitted only when its editable files are TypeScript source paths outside `main.ts` and fixtures, and its checks are short enough to compare against a command's whole output. Anything else is kept in `proposals.json` for a person to review.

A goal that fails in two runs is parked in `failures.json` until an operator removes its entry. Saved reasons retain their leading category and diagnostic tail within 1000 UTF-8 bytes, with `[truncated]` marking omitted middle text. Provider failures don't count toward that limit. A planning pass waits ten minutes after the last one, and the planner stops asking after three empty passes against the same objective and tip. Add `--watch` after the arguments to keep re-reading the manifest and resuming work every ten minutes. Run one loop per target and keep it in a terminal or run the same command under your process manager. SIGINT or SIGTERM lets the current pass finish and then stops the watch.

The worker and check runner owns a separate process group for each command. A timeout kills the group, not only its leader. The repair guard also stops a goal when a builder proposes a previously rejected tree or a different tree hits the same deterministic check or review failure. It keeps bounded signatures in private `repairs.json` and links to the original diff and failure evidence in `stall.json`. Signatures apply only to the same pinned base and contract (and target settings, for `run-target`). The dashboard shows an engine-owned failure category, not private check or reviewer output. To retry the same revision from scratch, stop the loop before clearing the signature ledger and the goal's failure record.

## Work on another repository

`run-target` lands goals in a repository other than Maxxing. A settings file outside that repository names the branch, the paths goals may edit or must not touch, the check and health commands, and any preinstalled dependency folders to copy into the sandbox.

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts run-target BARE_TARGET STATE_DIRECTORY QUEUE_JSON SETTINGS_JSON
```

```json
{
  "branch": "main",
  "editable": ["site/src/**", "README.md"],
  "protected": ["site/package.json", ".github/workflows/**"],
  "checks": [["bun", "run", "--cwd", "site", "build"]],
  "health": [["bun", "run", "--cwd", "site", "build"]],
  "dependencies": [{ "path": "site/node_modules", "from": "/absolute/path/to/site/node_modules" }],
  "landing": "local"
}
```

Each check runs in a sandbox with the network denied, reads limited to the snapshot, temporary directory and runtime files, and writes limited to the snapshot and temporary directory. Dependencies are copied with APFS copy-on-write, so build tools can write inside them without touching the originals. Goals in a target queue have no `language` member. `run-target` shares the scheduler, planner cooldown, parking rules, and `--watch` mode with `run`. Its planner may only use existing files allowed by the target settings and cannot choose commands: the settings file supplies checks and health. Only `local` landing on `main` is supported right now.

`run-target` also checks an existing Maxxing landing at startup and after it lands a goal. If health fails, it can restore that landing's exact parent tree, but only if the restoration respects the current path rules and passes health before `main` advances. It records both results and stops that pass. Git records the undo as `Rollback-Of: <landing-sha>`, so a later run can retry the same contract even if the state directory is gone. Repeated rollbacks count toward parking. A plain human `git revert` does not reopen a completed contract. Maxxing does not roll back a human tip or promote a restoration that fails health.

Use a private state directory for each dedicated target. To inspect multiple runs without sharing provider evidence, pass their bare repository, state directory, and queue manifest to the [dashboard](../../dashboard/README.md).

### Let the builder use workspace tools

Set `"builderMode": "workspace"` in the target settings to use `copilotBuilder` with file tools instead of sending source files in a patch prompt. The default is `"patch"`. Workspace mode can read the disposable checkout, so only use it for repositories you're authorized to send to Copilot. It doesn't give the agent shell, Git, web, or MCP tools. Maxxing collects the changed files, rejects edits outside the goal's `editableFiles`, and runs the same checks, independent review, health check, and ref update as patch mode. Large files don't need to fit in the builder prompt; the resulting diff still needs to fit the review prompt.

The workspace builder runs Linux Copilot in a local Docker container without mounting the host home, keychain, target store, or engine state. Use a trusted local Linux image with CA certificates, `/bin/sh`, and GNU `timeout`. Configure `MAXXING_WORKSPACE_IMAGE` with its full `sha256:` image ID, `MAXXING_WORKSPACE_DOCKER_SOCKET` with the canonical absolute path of the local Docker socket, and `MAXXING_WORKSPACE_COPILOT` with the canonical absolute path to the matching trusted Linux Copilot executable. Supply `COPILOT_GITHUB_TOKEN` in the environment. Maxxing does not pull the image or install the CLI. Run the same `run-target` command shown above.

The offline selfcheck covers workspace isolation and protected-path rejection. The live proof landed a one-line edit inside a 213 KB disposable target file with an unchanged protected file, then replayed at the same commit without credentials. `run` and `run-queue` continue to use patch builders.

### Sync or draft a goal explicitly

The loop stays local unless you run `pull` or `push`. Sync accepts a canonical local bare repository path or a GitHub HTTPS repository URL. It fetches into a disposable repository, checks the paths touched by incoming commits (even edits later undone), and verifies the new tip's health before moving a ref. Both commands refuse divergence or a change to the destination tip during verification. Push uses normal Git fast-forward rules, never force. For authenticated GitHub sync, use `MAXXING_SYNC_GITHUB_TOKEN` and make `gh` available to Git's credential helper.

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts pull BARE_TARGET STATE_DIRECTORY SETTINGS_JSON REMOTE
node --no-addons implementations/typescript/src/Maxxing/main.ts push BARE_TARGET STATE_DIRECTORY SETTINGS_JSON REMOTE
node --no-addons implementations/typescript/src/Maxxing/main.ts intake OWNER/REPO ISSUE_NUMBER SETTINGS_JSON EDITABLE_PATH
```

`intake` reads an open GitHub issue with the `maxxing-goal` label and prints a `needs-human` goal proposal. You supply one or more editable paths and the target settings supply the checks. The issue's title and body are proposal text, not permission to change paths or run commands. Review the printed goal before adding it to a queue. Intake never edits the issue, writes a queue, opens a PR, or starts implementation. It also accepts `MAXXING_SYNC_GITHUB_TOKEN` to read private issues.

## Check the local target

Pass the absolute path of your dedicated bare target to see its full `main` commit ID. This works without provider credentials or a state directory. If you need a target, copy the committed `main` branch into a disposable bare repository.

```sh
umask 077
demo="$(mktemp -d "${TMPDIR:-/tmp}/maxxing-typescript.XXXXXX")"
demo="$(cd "$demo" && pwd -P)"
target="$demo/target.git"
git init --bare --template='' --initial-branch=main "$target"
git --git-dir="$target" -c maintenance.auto=false \
  fetch --no-tags --no-write-fetch-head "$PWD" refs/heads/main:refs/heads/main
```

Disabling automatic maintenance for this fetch keeps `objects/info` empty during setup. The TypeScript adapter checks the target's on-disk layout before it reads `main` or starts a queue.

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts status "$target"
```

Look for one line in the form `main <commit-id>`.

## Bootstrapping history

Ruby landed the [TypeScript entry point](goals/bootstrap.json) at `610fa2a` and the [native engine](goals/engine.json) at `ecbc7f8`. The native TypeScript queue landed its own [help alias](goals/self-host.json) at `9335629` with sandboxed checks, independent review, and a fresh health check. The rebuilt runner replayed the goal with the branch still at that commit. The [Go bootstrap queue](goals/go-handoff.json) records the earlier handoff. TypeScript subsequently landed Go's [storage admission and locking](../go/goals/state-lock.json), then [the ledger and attempt receipts](../go/goals/state-followups.json).
