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

TypeScript landed the [state lock contract](goals/state-lock.json) at `5fb3dca` and replayed it without provider calls or ref movement. The adapter admits private state and confirms the lock using its open descriptor. Reservation writes, attempt receipts, and the native Go queue are subsequent stages.

```sh
implementations/go/bin/maxxing-go --fixture-go-state-lock
GO111MODULE=off go test -race ./implementations/go/src/Maxxing
```

The first command prints `PASS GoStateLockFixture`. The second runs the real filesystem checks on macOS, including contention with the system Ruby.
