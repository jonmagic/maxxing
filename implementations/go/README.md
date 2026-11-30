# Go implementation

The native TypeScript queue landed the standalone Go CLI at `ed9f8e8` after sandboxed checks, independent review, and a fresh health check. The native Go queue and self-build are the next milestones.

Run these commands from the repository root with Go installed.

```sh
mkdir -p implementations/go/bin
GO111MODULE=off go build -trimpath -buildvcs=false -o implementations/go/bin/maxxing-go implementations/go/src/Maxxing/*.go
implementations/go/bin/maxxing-go --version
implementations/go/bin/maxxing-go selfcheck
```

Look for `maxxing-go 0.1.0` and `selfcheck passed`. The [Go agent guide](AGENTS.md) covers source layout and fixture boundaries. The [engine map](../../docs/engine-map.md) describes the shared queue and verification behavior.

## Verify the macOS state adapter

TypeScript landed the [state lock contract](goals/state-lock.json) at `5fb3dca`, the reservation ledger at `af3534e`, and attempt receipts at `f0e783c`. All three replayed without provider calls or ref movement. The adapter admits private state, confirms the original lock using its open descriptor, records reservations within the rolling 24-hour allowance, and writes receipts under the pinned attempt directory. The [ledger and receipt contracts](goals/state-followups.json) describe what each change verifies. Native Go queue dispatch is still in progress.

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
