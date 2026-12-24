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

It prints one line when it stops, such as `wait idle new-goal`. A completed queue or an operator drain exits 0. Running it again does no new work for goals that already landed. Set `"retryFailedCandidate": true` to let a second builder attempt use the previous check failure or review rejection. Each candidate must pass the same checks, review, and fresh health check.

Patch builders return `{"edits":[{"path":"...","old":"exact unique text","new":"replacement text"}]}`. Use `"old":null` to create a file, or `{"path":"...","delete":true}` to delete an existing file. A deletion cannot share a path with another edit, and it must pass the same editable-file and protected-path guards as a replacement. Checks and health run against the resulting tree with deleted files absent; the reviewer sees the deletion in the diff.

Valid rejection reasons are kept below 1024 UTF-8 bytes, with `[truncated]` marking a shortened reason. A long rejection is still a rejection and feeds the builder's repair round; oversized approval reasons remain invalid. Genuinely malformed output gets one fresh call to the same independent reviewer on the same candidate, even without builder retries enabled; Maxxing keeps both `review.json` and `review-retry.json`. A second malformed reply fails closed without a landing. The first review retains its 72,000-byte request limit; the retry adds a format reminder only when it fits, otherwise reusing the original request. Check diagnostics use bounded decoded stdout/stderr tails in repair prompts; `gate.json` retains the original base64-encoded streams.

When the manifest has an `objective` and the queue drains, `run` asks the planner for up to two new goals. Start with `"goals": []` if the planner should write the first contract. It sees the TypeScript source paths it may edit, example checks, recent landings, and failed goals with their reasons. A proposal is admitted only when its editable files are TypeScript source paths outside `main.ts` and fixtures, and its checks are short enough to compare against a command's whole output. Anything else is kept in `proposals.json` for a person to review.

A goal that fails in two runs is parked in `failures.json` by default. If a target goal has another attempt available, `run-target` finishes other ready work, then reports `plan skipped: retry-pending` instead of generating more goals ahead of the retry. The next run can retry it without operator action. Read `escalations/<goal-id>.md` for its attempt history and use `retry` to clear the goal's counter and escalation without erasing its attempt evidence. Provider outages and network problems do not count toward parking. If a candidate was already rejected, the engine saves that charge before starting repair. A successful repair clears the provisional charge. A failed repair counts once for the dispatch, including after a restart. `provider-health.json` records each provider's cooldown, which grows with consecutive failures and tops out at ten minutes. The next successful call clears it. `attempt-history.json` keeps bounded repair diagnostics, and repeated failures across goals produce proposals in `improvements/` for an operator to consider; they do not dispatch work.

The read-only `improvements STATE [--json]` report counts failed attempts for each goal and failure signature. It uses the parking counter only when no matching attempts are recorded, so a failed run cannot inflate the same proposal twice.

When the journal links the same failure to at least two goals, `improvements` also runs an in-memory replay. The first goal identifies the signature. For each later goal, the replay asks what would have been skipped by stopping instead of retrying after the first match. It compares only the next attempt on the same contract. A different failure is not evidence of wasted work. A successful retry argues against stopping, even though it does not by itself prove a retained outcome. Interventions, parking and incomplete matches leave the case unscored.

Inspect `retryReplay` in JSON or the retry section in the draft. `investigate` means all observed held-out retries repeated the failure, not that stopping is safe. The replay makes no provider calls, claims no dollar savings, and never schedules the proposal or changes policy. It needs an intact private event journal of at most 4 MiB; a missing journal leaves the original proposals without replay results.

The normal planning cooldown is ten minutes. A standalone watch stops asking after three passes without a landing against the same objective and tip. Finite runs reset that count on a runnable admission. A proposal held for human review or blocked on an unfinished dependency does not reset this count. `run-target` rejects a plan that names a prerequisite outside the verified landings and earlier proposals in that batch. A dependent proposal stays on hold if the earlier proposal fails admission. This does not change dependencies in operator-authored goals. The worker still picks up runnable goals and operator retries. Add `--watch` to keep the engine running. Run one loop per target. SIGINT or SIGTERM finishes active checks, cancels any approval wait, and stops the watch before the next attempt.

### Keep a queue moving

Use `run --watch` for the TypeScript engine or `run-target --watch` for a dedicated target. Put the flag after the positional arguments. Each queue needs one owner. After a planned batch lands without a failure, the engine confirms the goal in Git, releases the queue lock, reloads the settings and goals and immediately checks what can run next. A fresh tip can receive another plan right away after a productive pass in the same direction. Each pass can repeat baseline health checks. A rollback, failed attempt or empty plan alone never requests an immediate pass.

Both watches check controls, goal files, steering, applicable settings and main ref metadata every half second while idle. With no explicit deadline, they check again within ten minutes. File changes can wake the queue sooner.

Automatic goals run before a ready sibling that requires human approval. While a watch waits for approval, a queue edit or new retry request cancels the held candidate and releases the queue for a fresh pass. Approval always applies to one exact attempt and commit. A rebuilt candidate needs a new decision.

Use a finite command for a bounded run. Watch mode has no overall daily spending cap. Model-specific allowances still apply, and productive batches can use them more quickly. Never start a watch beside a portfolio worker on the same target. The lock covers individual passes and is released while idle.

With no planner, a final stalled command before landing records the failure and releases the queue without another full Git scan. A pending retry, another unresolved goal or uncertainty about a ref update keeps the normal verification path.

The command watchdog kills the process group when a command finishes, times out, or loses its engine owner, even if the owner was killed abruptly. Provider commands also have a silence deadline. Workspace builders can be stopped for streaming output without Git progress. A retry sees bounded failure feedback and starts by diagnosing the baseline. After a stall or recurring failure it is told to try a smaller, different approach. The repair guard stops a goal when a previously rejected tree returns or a different candidate hits the same deterministic failure on the same base. It keeps private signatures in `repairs.json` and links to the original diff and failure evidence in `stall.json`. Stop the loop before clearing state to retry from scratch.

## Set up Markdown goals and steering

Run `node --no-addons implementations/typescript/src/Maxxing/main.ts init REPO_DIR` on a checkout you control. It creates `.maxxing/config.json`, `ambition.md`, `hills.md`, `constraints.md`, `goals/`, and a private, ignored `state/` directory, without replacing existing files. Detected check commands are suggestions for goal frontmatter, not settings that enable checks globally. Edit these documents in the checkout, then pass the path to its `.maxxing/goals` directory in place of `QUEUE_JSON` to `run`, `run-queue`, or `run-target`. The engine still writes only to the separate bare target and the state directory you supply.

The ambition tells the planner what outcome to pursue. Hills describe milestones; use `hill` on a goal to give its builder and reviewer the relevant section. Constraints tell all three what must stay true. The engine looks for steering above the queue file or goal directory; the nearest steering directory or config wins. Older `maxxing.json` and `maxxing/*.md` layouts still load. Markdown directories default to distinct built-in Copilot builder and reviewer routes and can optionally override `routes` (`copilotBuilder`, `copilotReviewer`, `openAiBuilder`, `claudeBuilder`) in `.maxxing/config.json`.

```markdown
---
id: clarify-readme
title: Clarify the first command
paths: [README.md]
checks: ['grep -q "Getting started" README.md']
approval: required
---
Explain which command to run first and what success looks like.
```

`paths` limits what a goal can edit. `checks` lists commands, optionally followed by `=> EXPECTED_OUTPUT` for a self-host check. For `run-target`, the settings file remains the authority for executable checks, health, and forbidden paths. Use `dependsOn` to wait for other goal IDs, `priority` to choose among ready Markdown goals, or `maxAttempts` to override the loop's default parking threshold. Scheduling-only edits do not reopen a landed goal; changing the semantic contract does.

`approval: required` (also `human`), `landing: approve` in steering, and configured protected steering paths require operator approval. Set `protectedPaths` to repository-relative files or directories ending in `/`. Steering cannot authorize paths forbidden by target settings. `off` and `pr` modes do not land directly in this version. Approval applies to a single candidate commit and attempt. The engine still requires a fresh health check and refuses the update if the base changed. A restart discards a candidate still waiting for approval.

## Inspect and steer an engine

The examples below omit the `node --no-addons implementations/typescript/src/Maxxing/main.ts` prefix. Pass the same bare repository, state directory, and queue file or goal directory to the CLI and [dashboard](../../dashboard/README.md).

| Command | What it does |
| --- | --- |
| `status BARE_REPO [STATE] [QUEUE_OR_GOALS] [--json]` | Prints `main SHA` with just a repository. Include `STATE` for the operator view or `--json` for machine-readable status. Without `STATE`, JSON status reads `.maxxing/state` in the current directory. |
| `events STATE [--follow] [--kind KIND] [--goal ID] [--limit N] [--pretty]` | Reads recent events as JSON Lines by default. Use `--pretty` for one human-readable line per event and `--follow` to stream new events. |
| `telemetry STATE [--json]` | Summarizes first attempts, rework, landings, repeated failures and phase timings from local engine records. Product feedback and [supervisor discovery](../../docs/operating-loops.md) are separate. |
| `improvements STATE [--json]` | Shows recurring failure patterns and eligible retry comparisons without dispatching a goal. |
| `story BARE_REPO STATE [QUEUE_OR_GOALS] [--scorecard FILE] [--format md\|json] [--write PATH]` | Reports the Git landing timeline, goal and recovery times, failures, and hill progress. An optional scorecard measures verified outcomes per billed USD. Prints Markdown unless you select JSON or write it to a file. |
| `pause STATE [--reason TEXT]` / `resume STATE` / `drain STATE [--reason TEXT]` | Pauses before the next attempt, clears pause and drain, or finishes active work and stops. A drain cancels an approval wait that has not been decided. |
| `retry STATE ID --once [--guidance TEXT]` | Allows one builder attempt on a recorded escalation. Skips internal repair, triage and builder fallback after an attempt starts. Preserves the failure count and refuses a dismissal or pending request. |
| `retry STATE ID [--guidance TEXT]` / `dismiss STATE ID [--reason TEXT]` | Retries a parked or dismissed goal with optional builder guidance, or skips the goal without treating it as landed. |
| `approve STATE ID --attempt ATTEMPT --commit SHA [--note TEXT]` / `reject STATE ID --attempt ATTEMPT --commit SHA [--reason TEXT]` | Decides the exact verified candidate shown in status. Rejecting discards it and keeps feedback private for the next explicit retry. |
| `hypothesis STATE ID --claim TEXT --baseline TEXT --comparison TEXT --rule TEXT [--replay-study retry-analysis]` | Registers a falsifiable hypothesis in `experiments/hypotheses/ID.json` before testing. `--replay-study retry-analysis` explicitly registers a replay of the existing retry analysis; hypotheses are never backfilled from activity. |
| `finalize-experiment STATE ID --experiment ID --comparison record:comparisons/NAME.json --observation TEXT --result supported\|rejected\|inconclusive --decision TEXT --evidence REF... [--verification agent-recorded\|independent --verifier REF]` | Finalizes a registered hypothesis into `experiments/results/EXPERIMENT.json`. |

Experiment records are private, atomically written, symlink-safe and idempotent on exact replay (timestamps are kept from the first write); conflicting IDs, a missing registration, a second experiment for one hypothesis, unresolvable evidence and control characters are errors. The comparison must be a `record:` under `comparisons/` whose JSON declares `"completed": true`; a retry request, test count, model call or improvement draft does not qualify, and a registered retry-analysis replay may cite `record:attempt-history.json` or `record:failures.json`. Evidence references are `record:PATH`, `attempt:ID` or `commit:SHA` and must resolve. Read-only consumers get hypothesis records (`version`, `kind: hypothesis`, `id`, `claim`, `baseline`, `plannedComparison`, `outcomeRule`, `study`, `registeredAt`) and experiment records (`version`, `kind: experiment`, `experimentId`, `hypothesisId`, `study`, `registeredAt`, `observation`, `result`, `decision`, `comparison`, `evidence`, `verification`, `completedAt`). `study` is `prospective` or `retry-analysis-replay`. `verification.kind` is `agent-recorded` unless `independent` names a resolvable `ref`. Render all fields as text only; there is no dashboard write route.

The loop checks operator requests again after Git history inspection. An explicit retry can make a goal that failed earlier in the same run eligible before the next planning pass. Only dispatch consumes the request, and unfinished prerequisites still block it. `run-target` also rechecks pauses, drains and dismissals before starting each builder attempt. These controls do not cancel a build already in progress.

`events.jsonl` records dotted events such as `attempt.started`, `attempt.failed`, `goal.landed`, `goal.escalated`, `approval.requested`, and `action.applied`. `active-attempt.json` is the current process heartbeat; the CLI and dashboard show whether that process still exists. `paused.json`, `drain.json`, `retry-requests/`, `dismissed/`, and `approvals/` are local operator requests, not evidence that a command landed. Only Git's `Goal-Id` and `Contract-Hash` trailers establish a landing. Keep the whole state directory private even if you share the dashboard's bounded view.

`plan.finished` carries the planning attempt ID, including on failure. Its successful categories distinguish `empty` from `proposed`; a proposal is not yet an admission. `plan.skipped` records a cooldown, empty-pass limit, pending escalations or pending retry without creating an attempt. `plan.failed` reports a preparation failure before inference. Neither needs a billing entry. Older journals can contain unlinked completions; the scorecard leaves billing unknown when it cannot match them to a single planner attempt.

The three-pass limit counts passes without a landing in standalone watches and passes without a runnable admission in finite runs. A new tip or a change to the objective, ambition, hills or constraints lets it reconsider after the normal cooldown. Saved proposals from an earlier direction require human review. Changing direction does not reset provider allowances or change previously admitted contracts.

### Goal timing

Run `story BARE_REPO STATE QUEUE_OR_GOALS` for wall-clock intervals through verified local landing, not GitHub sync. `--format json` includes `goalTiming.samples` per goal and contract, `intervals` in milliseconds (count, mean, median and nearest-rank p90), `unfinished` goal IDs and `missingEvidence` by commit. Supply the goals path to include unfinished operator goals alongside planner admissions. Dismissed work is excluded.

`run` and `run-target` record the first observation of each Markdown contract as `goal.queued`, including dependency waits. This is not the file creation time. Planner timing starts at `proposal.admitted` after the admission is saved, never at a held proposal. Missing entry times stay unknown, including for builds that predate recording. They do not prevent measuring the first build to landing.

Queue wait ends at the first build attempt. Active time includes each attempt through failure or landing, including checks, review and any approval wait. Time between attempts includes scheduling delays, other goals, triage and cooldowns. Recovery starts when the first failure is recorded; a separate interval includes the failed attempt itself. Same-goal operator actions or approval decisions mark assisted recovery. Ambiguous interruptions are unknown. Automatic means no recorded intervention during the build sequence, not independent goal selection.

Only retained changes with matching Git trailers, journal events and private check, review and health receipts contribute. Baseline health checks, replay and reversed landings do not count. The journal must be intact, private and at most 4 MiB. A partial journal can still supply ordinary story fields, but not timing. The report flags truncated Git history.

### Verified progress per dollar

Run `story BARE_REPO STATE --scorecard FILE --format json` against a TypeScript event journal. In the scorecard, group commits by independently useful outcome, not by patch count. The operator judges which changes belong together and whether they deliver the behavior. Use full commit hashes and a UTC interval including `from` but excluding `until`. The following example uses synthetic identifiers and prices.

```json
{
  "version": 1,
  "from": "2026-01-01T00:00:00Z",
  "until": "2026-01-02T00:00:00Z",
  "outcomes": { "cold-replay": ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] },
  "billing": {
    "complete": true,
    "usdByAttempt": { "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb": 1.25, "cccccccccccccccccccccccccccccccc": 0.75 }
  }
}
```

Each outcome counts once only when every named commit is retained in the scanned Git history and its goal, attempt and contract match the journal and private check, approval and health receipts. Duplicate commits or verified goals are rejected. Use a complete private journal (up to 4 MiB). Keep scorecards private; the report includes aggregates, not itemized charges.

Omit `billing` if attributable invoices are unavailable. Set `complete` only when the amounts cover the full interval, including planning, builds, failures, review, triage and retries. Assign each charge once to the relevant `attempt.started` ID, including any follow-up calls for that attempt. Include local-only attempts with an explicit zero only when known to be unbilled. Maxxing checks coverage, not invoice authenticity. An open interval, a split or unfinished attempt, missing charges, incomplete billing, zero total spend or an unverified outcome leaves `scorecard.verifiedPerUsd` null (`unknown` in Markdown). Credits, tokens, estimates and account-wide spending are not billed USD for this run.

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

Both loops can roll back an unhealthy Maxxing landing at startup or after landing a goal. They restore only the culprit's exact parent tree, subject to the current path rules and a fresh repair check before advancing `main`. For `run`, the culprit's checks and any configured regression checks verify the landing; the parent must pass the trusted gate and regression checks, not a check that expects the new feature. `run-target` uses the target health commands for both trees. A verified undo has a `Rollback-Of: <landing-sha>` trailer, so the same contract can be retried even if state is lost. Repeated rollbacks count toward parking. A plain human `git revert` does not reopen a completed contract. Maxxing does not roll back a human tip or promote an unhealthy restoration.

Use a private state directory for each dedicated target. To inspect multiple runs without sharing provider evidence, pass their bare repository, state directory, and queue manifest to the [dashboard](../../dashboard/README.md).

The planner receives retained goals in Git history order, starting at the pinned tip, rather than in the order they were added to the queue. The steering summary shows the first 20. Older verified goals remain available as prerequisites. The history walk matches goal, ambition and contract hash, and excludes verified rollbacks.

For `run-target`, declare selectable hill IDs as level-two headings such as `## reduce-rework` in `hills.md`. Use lowercase letters or digits separated by single hyphens, up to 128 characters. A proposal can name one of these IDs in `hill`; the engine checks it again at admission and records it as `Ambition-Id`. An unknown ID is not admitted. With a hills document or several different ambitions in the queue, untagged proposals are `unassigned` instead of borrowing the first goal's ambition. Already admitted contracts and earlier Git trailers keep their original identities for replay. A hill label does not authorize paths, commands or publication.

At each proposal decision the engine also appends a bounded private `proposal.held` or `proposal.admitted` event with a provenance record: proposal ID, identity (the contract hash when admitted, otherwise a hash of the proposal), planner pass ID, declared hill, decision time, disposition and a sanitized `whyNow` of at most 160 characters. `admitted.json` and contract hashes are unchanged, and the admission event is emitted only after `admitted.json` is written. Proposals saved from an earlier pass have no pass ID and no rationale unless one was stored; missing lineage stays unknown. Replays don't repeat a record, and a persistence failure stops the run rather than being skipped. Records cover decisions made by this version only and carry no prompts, credentials or other proposal fields. This changes no planner authority, budget, routing or scheduling.

### Let the builder use workspace tools

Set `"builderMode": "workspace"` in the target settings to use `copilotBuilder` with file tools instead of sending source files in a patch prompt. The default is `"patch"`. Workspace mode can read the disposable checkout, so only use it for repositories you're authorized to send to Copilot. It doesn't give the agent shell, Git, web, or MCP tools. Maxxing collects the changed files, rejects edits outside the goal's `editableFiles`, and runs the same checks, independent review, health check, and ref update as patch mode. Large files don't need to fit in the builder prompt; the resulting diff still needs to fit the review prompt.

The workspace builder runs Linux Copilot in a local Docker container without mounting the host home, keychain, target store, or engine state. Use a trusted local Linux image with CA certificates, `/bin/sh`, and GNU `timeout`. Configure `MAXXING_WORKSPACE_IMAGE` with its full `sha256:` image ID, `MAXXING_WORKSPACE_DOCKER_SOCKET` with the canonical absolute path of the local Docker socket, and `MAXXING_WORKSPACE_COPILOT` with the canonical absolute path to the matching trusted Linux Copilot executable. Supply `COPILOT_GITHUB_TOKEN` in the environment. Maxxing does not pull the image or install the CLI. Run the same `run-target` command shown above.

With an objective, workspace mode also runs the planner on the reviewer route with `view`, `glob`, and `grep` in a separate read-only checkout of the pinned commit. It can inspect the entire tracked tree, but can only propose changes within the target rules. The patch planner's 40,000-byte combined file limit does not apply to workspace goals. Both target modes provide recent admission holds and bounded failure evidence, including whether a builder returned tool calls instead of edits before any checks ran. Neither mounts the private evidence directory.

When the last workspace attempt failed a check or was rejected in review, the next builder starts with those edits only if the repair record matches the attempt, tree, base commit, contract and target settings. Maxxing checks the restored edits against the original checkout before exposing them to the builder. It then verifies the entire repaired change against that same base. Repeating a rejected candidate still stops the repair.

Before parking a workspace goal for a failed check or rejected review, `run-target` can ask the reviewer route for a tool-free diagnosis of the contract, diff and failure. Only a strict retry decision grants one guided attempt per contract, recorded privately in `triage-<contract-hash>.json` before dispatch. Repair goals, approval-required changes, repeated rejected candidates and operator rejections do not get this retry. The retry must pass all the usual gates. Triage cannot change a goal or mark it landed.

The offline selfcheck covers workspace isolation and protected-path rejection. The live proof landed a one-line edit inside a 213 KB disposable target file with an unchanged protected file, then replayed at the same commit without credentials. `run` and `run-queue` continue to use patch builders.

### Prepare a local review draft

For a dedicated `run-target` repository, record the approved full `main` commit ID before work begins (`BASE`) and the proposed full `main` commit ID after landing (`HEAD`). Use the same goals directory or queue JSON, state and settings as the run.

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts prepare-review BARE_TARGET STATE_DIRECTORY QUEUE_OR_GOALS SETTINGS_JSON BASE HEAD
```

The command prints a `needs-human` JSON draft with a title, Markdown body, exact revision range and per-commit paths and evidence IDs. It walks up to 32 consecutive local target landings from the current head back to the specified base. Each commit must match the configured or planner-admitted contract, current path rules, recorded diff bytes, check and health commands, independent approval and any required operator approval. Stale heads, merges, rollbacks, missing evidence and empty changes are refused. This inspects prior evidence; it does not rerun commands or independently judge whether the result meets the intended outcome.

Inspect the draft and the actual diff locally. The draft omits raw patches, provider replies and command output, but goal titles and paths can still be private. It never creates a branch, contacts GitHub, opens a PR or grants publication authority. The offline integration fixture uses scripted providers to plan two dependent changes from an empty queue and assemble a draft in a disposable repository with no remote.

### Sync or draft a goal explicitly

The loop stays local unless you run `pull` or `push`. Sync accepts a canonical local bare repository path or a GitHub HTTPS repository URL. It fetches into a disposable repository, checks the paths touched by incoming commits (even edits later undone), and verifies the new tip's health before moving a ref. Both commands refuse divergence or a change to the destination tip during verification. Push uses normal Git fast-forward rules, never force. For authenticated GitHub sync, use `MAXXING_SYNC_GITHUB_TOKEN` and make `gh` available to Git's credential helper.

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts pull BARE_TARGET STATE_DIRECTORY SETTINGS_JSON REMOTE
node --no-addons implementations/typescript/src/Maxxing/main.ts push BARE_TARGET STATE_DIRECTORY SETTINGS_JSON REMOTE
node --no-addons implementations/typescript/src/Maxxing/main.ts intake OWNER/REPO ISSUE_NUMBER SETTINGS_JSON EDITABLE_PATH
```

`intake` reads an open GitHub issue with the `maxxing-goal` label and prints a `needs-human` goal proposal. You supply one or more editable paths and the target settings supply the checks. The issue's title and body are proposal text, not permission to change paths or run commands. Review the printed goal before adding it to a queue. Intake never edits the issue, writes a queue, opens a PR, or starts implementation. It also accepts `MAXXING_SYNC_GITHUB_TOKEN` to read private issues.

## Check your machine with doctor

`doctor [BARE_REPO] [--json]` is a local preflight. It checks the Node path (Homebrew expected on macOS), `sandbox-exec`, `git`, and the `copilot`, `codex`, and `claude` binaries on `PATH`, warning when a provider resolves through a version-manager shim such as mise or asdf, which can break under an isolated `HOME`. With `BARE_REPO` it also checks for `HEAD`, `refs/heads/main`, and empty `hooks/` and `objects/info`. It exits 1 if any check fails, otherwise 0.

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

Use `bash implementations/typescript/run-self-host.sh BARE_TARGET STATE_DIRECTORY implementations/typescript/goals/self-host.json` with a dedicated bare target. When the historical goal is already in Git, the script checks the pinned runner and compares the two current help outputs byte for byte without replaying the old exact usage line.
