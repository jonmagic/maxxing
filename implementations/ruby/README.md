# Ruby implementation

Run the selfcheck from the repository root with the macOS system Ruby and Command Line Tools. It uses a disposable Git repository.

```sh
/usr/bin/ruby --disable=gems -c implementations/ruby/src/Maxxing/main.rb
/usr/bin/ruby --disable=gems implementations/ruby/src/Maxxing/main.rb selfcheck
```

Look for `selfcheck passed`. For a live queue, supply a dedicated local bare repository with committed Ruby source, its separate state directory, and a Ruby queue manifest. Have the provider CLIs for the selected routes authenticated on PATH.

```sh
/usr/bin/ruby --disable=gems implementations/ruby/src/Maxxing/main.rb run-queue BARE_TARGET STATE_DIRECTORY QUEUE_JSON
```

Replace the three placeholders with your paths. The [first queue walkthrough](../../docs/first-queue.md) shows how to create a target, read the commit trailers, and find the evidence. The [engine map](../../docs/engine-map.md) links to the Ruby implementation, and the [Ruby agent guide](AGENTS.md) covers source layout and fixture boundaries.

## Bootstrapping history

The Swift engine landed the [adapter contracts](goals/bootstrap.json) and the [native engine contracts](goals/engine.json) in the pilot. The Ruby queue then landed its own [help alias](goals/self-host.json) at `76f3b98` after independent review and sandboxed verification. The rebuilt Ruby runner passed selfcheck and replayed the contract with the branch still at that commit.

The Ruby engine landed the [TypeScript verifier and profile](goals/typescript-handoff.json) at `2bf6f20` and `be31d7c`. It landed the [TypeScript entry point](../typescript/goals/bootstrap.json) at `610fa2a` and finished the [native queue](../typescript/goals/engine.json) at `ecbc7f8`. TypeScript took over at its verified [self-build](../typescript/README.md).
