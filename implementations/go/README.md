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
