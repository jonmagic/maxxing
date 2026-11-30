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

## Verify the macOS state lock

TypeScript landed the [state lock contract](goals/state-lock.json) at `5fb3dca` and the [reservation ledger contract](goals/state-followups.json) at `af3534e`. Both replayed without provider calls or ref movement. The adapter admits private state, confirms the original lock using its open descriptor, and records reservations durably within the rolling 24-hour allowance. Go attempt receipts and native queue dispatch are the next stages.

```sh
implementations/go/bin/maxxing-go --fixture-go-state-lock
implementations/go/bin/maxxing-go --fixture-go-state-ledger
GO111MODULE=off go test -race ./implementations/go/src/Maxxing
```

The first two commands print `PASS GoStateLockFixture` and `PASS GoStateLedgerFixture`. The race-enabled tests exercise the real macOS filesystem, including contention with the system Ruby, concurrent reservations, and replacement of the lock or prepared ledger file.
