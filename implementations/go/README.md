# Go implementation

TypeScript bootstrapped Go's native queue. Go then [fixed its own planner](https://github.com/jonmagic/maxxing/commit/a100873889d9af82ced941825c119cc86dbec37f) and the rebuilt binary recognized that landing with empty state and no provider commands.

Run these commands from the repository root with Go installed.

```sh
mkdir -p implementations/go/bin
GO111MODULE=off go build -trimpath -buildvcs=false -o implementations/go/bin/maxxing-go implementations/go/src/Maxxing/*.go
implementations/go/bin/maxxing-go --version
implementations/go/bin/maxxing-go selfcheck
```

Look for `maxxing-go 0.1.0` and `selfcheck passed`. The [Go agent guide](AGENTS.md) covers source layout and fixture boundaries. The [engine map](../../docs/engine-map.md) describes the shared queue and verification behavior.

## Run a finite queue

```sh
implementations/go/bin/maxxing-go run-queue BARE_TARGET STATE_DIRECTORY QUEUE_JSON
```

Use a dedicated bare repository with `main` and a separate private state directory. Supply absolute physical paths to both, without symlinks or overlap. Use only trusted, engine-owned history: replay recognizes Git trailers, not signatures. Live execution requires Apple silicon macOS, Homebrew Go, Command Line Tools Git, `sandbox-exec`, `hdiutil` and authenticated provider CLIs. The target must contain the Go implementation. The runner checks goals in order, skips exact prior landings and attempts only the first pending goal per invocation. `landed` means the ref advanced; `already-landed` means every goal matched. Run again to process the next goal.

The [contracts](src/Maxxing/contracts.go) require a reviewer model distinct from both builders, even when the OpenAI allowance is zero. Use only editable Go files under `implementations/go/src/Maxxing/`; `main.go` and filenames containing `fixture` are protected. The manifests in `goals/` describe historical TypeScript handoffs, not inputs for the native Go runner.

Set `retryFailedCandidate` to `true` to allow one more attempt after failed candidate checks or an explicit reviewer rejection. A malformed review, provider error, state cleanup failure or moved Git ref stops the run without another build. Required context files must be readable before the builder runs; editable files can be new. If a source read fails, the queue reports the path and cause before calling the builder.

### Check recovery decisions

```sh
GO111MODULE=off go test -count=1 -run '^TestQueueRecovery$' ./implementations/go/src/Maxxing
```

This [offline regression test](src/Maxxing/queue_recovery_fixture_test.go) drives the native dispatcher with in-memory adapters. It observes provider calls, new attempts, ref updates and error causes rather than relying on how the dispatcher classifies a failure. It also verifies that an explicit rejection followed by a successful repair can land once.

The same test distinguished four historical failures from their corrections even though each revision passed its own `selfcheck`: a [retry after a ref conflict](https://github.com/jonmagic/maxxing/commit/fa7f192b0a3985d3f5a89e3cb1ddd0d6575e0598), [a malformed review and a cleanup failure accompanying rejection](https://github.com/jonmagic/maxxing/commit/9197effb07ad35c92df588149b2fe4602d5ba18a), and [a missing path in a source-read error](https://github.com/jonmagic/maxxing/commit/356758a863d0df186e2dee49b87e2db0b673ef88). This is a retrospective check of known failures, not evidence of future savings. It runs under `go test`, not the candidate binary's `selfcheck`.

### Replay the self-host proof

Save this as `queue.json` outside the target. The contract distinguishes an explicitly empty file inventory (no files allowed) from an omitted inventory (validate path shape only).

```json
{
  "openAiCallsPerDay": 0,
  "openAiBuilder": { "provider": "openai", "model": "gpt-5.4", "effort": "low" },
  "copilotBuilder": { "provider": "copilot", "model": "claude-sonnet-5.5", "effort": "low" },
  "copilotReviewer": { "provider": "copilot", "model": "gpt-5.3-codex", "effort": "low" },
  "goals": [{
    "id": "go-empty-planner-inventory",
    "ambitionId": "hill-6-go-bootstrap",
    "title": "Respect an explicitly empty planner file inventory",
    "body": "When planProposals receives a non-nil empty file inventory expanded as []string{}..., no source files are available. Reject a proposal that would edit any file with errInvalidPlannerReply. Preserve shape-only validation when the inventory is omitted or nil, existing nonempty inventory checks, and valid empty-goals replies. Extend goPlannerFixture with a regression that fails on the old implementation and covers those distinctions. Keep the variadic API and all existing assertions. Only make small exact-fragment edits; do not rewrite entire files.",
    "language": "go",
    "editableFiles": ["implementations/go/src/Maxxing/planner.go", "implementations/go/src/Maxxing/planner_check.go"],
    "contextFiles": [],
    "checks": [
      { "args": ["--fixture-go-planner"], "expectedOutput": "PASS GoPlannerFixture" },
      { "args": ["--fixture-go-planner-pass"], "expectedOutput": "PASS GoPlannerPassFixture" },
      { "args": ["selfcheck"], "expectedOutput": "selfcheck passed" }
    ]
  }]
}
```

After building the binary above, run from a full checkout containing the self-landing. Replace `QUEUE_JSON` with the path to the saved file. This replay uses a fresh disposable target, empty state and no provider on `PATH`.

```sh
proof=$(mktemp -d)
proof=$(cd "$proof" && pwd -P)
mkdir -m 700 "$proof/state" "$proof/no-providers"
git init --bare --quiet --template= --initial-branch=main "$proof/target.git"
git --git-dir="$proof/target.git" -c maintenance.auto=false fetch --quiet --no-tags --no-write-fetch-head "$PWD" a100873889d9af82ced941825c119cc86dbec37f:refs/heads/main
env -i HOME="$proof" TMPDIR="$proof" PATH="$proof/no-providers" LC_ALL=C implementations/go/bin/maxxing-go run-queue "$proof/target.git" "$proof/state" QUEUE_JSON
git --git-dir="$proof/target.git" rev-parse main
```

Expect `already-landed` and `a100873889d9af82ced941825c119cc86dbec37f`. Replay creates no new attempt. On a live landing, inspect `STATE_DIRECTORY/evidence/ATTEMPT_ID/` for `diff.patch`, `gate.json`, `review.txt` and `health.json`. The commit's `Attempt-Id` identifies the directory. Keep it private.

## Verify the macOS state adapter

TypeScript landed the [state lock contract](goals/state-lock.json) at `5fb3dca`, the reservation ledger at `af3534e`, and attempt receipts at `f0e783c`. All three replayed without provider calls or ref movement. The adapter admits private state, confirms the original lock using its open descriptor, records reservations within the rolling 24-hour allowance, and writes receipts under the pinned attempt directory. The [ledger and receipt contracts](goals/state-followups.json) describe what each change verifies.

```sh
implementations/go/bin/maxxing-go --fixture-go-state-lock
implementations/go/bin/maxxing-go --fixture-go-state-ledger
implementations/go/bin/maxxing-go --fixture-go-state-receipts
GO111MODULE=off go test -race ./implementations/go/src/Maxxing
```

The three CLI fixtures print `PASS GoStateLockFixture`, `PASS GoStateLedgerFixture`, and `PASS GoStateReceiptsFixture`. The race-enabled tests exercise the real macOS filesystem, including Ruby lock contention, concurrent reservations, case-only renames, and exclusive writes that preserve binary receipt bytes.

## Verify the review, provider and Git object adapters

TypeScript landed the [reviewer prompt and verdict reader](goals/native-engine.json) at `256f46c`, the tool-free provider transport at `c00e288`, and the pure Git object and trailer rules at `c0ed395`. Each passed sandboxed checks, a live Copilot review and a fresh health check, then replayed with both provider commands disabled.

```sh
implementations/go/bin/maxxing-go --fixture-go-review
implementations/go/bin/maxxing-go --fixture-go-inference
implementations/go/bin/maxxing-go --fixture-go-git-objects
```

Look for `PASS GoReviewFixture`, `PASS GoInferenceFixture` and `PASS GoGitObjectsFixture`. These fixtures run in memory. To send one real request through the Copilot CLI, set `MAXXING_LIVE_COPILOT_MODEL` to a model your login offers.

```sh
MAXXING_LIVE_COPILOT_MODEL=MODEL GO111MODULE=off go test -run TestLiveCopilotInference ./implementations/go/src/Maxxing
```

Replace `MODEL` with the model name. The test asks for one word and fails unless the reply passes the transport's checks.
