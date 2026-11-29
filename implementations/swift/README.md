# Swift implementation

Use macOS with the Command Line Tools. Build from the root of the checkout, then run the local selfcheck with fixture providers.

```sh
bash implementations/swift/build.sh implementations/swift/src/Maxxing implementations/swift/bin/maxxing-swift
implementations/swift/bin/maxxing-swift selfcheck
```

Look for `selfcheck passed`. The check covers the Swift Git fixture, provider routing, sandbox isolation, and process cleanup.

For live work, use a dedicated local bare Git target with committed Swift source, its separate state directory, a Swift queue manifest, and authenticated provider CLIs for the selected routes. Replace the three placeholders with your paths.

```sh
implementations/swift/bin/maxxing-swift run-queue BARE_TARGET STATE_DIRECTORY QUEUE_JSON
```

The [Swift self-build contract](goals/self-host.json) records the help alias that landed at `ff98a5f` in the pilot. The rebuilt runner recognized the change on replay. Follow the [first queue walkthrough](../../docs/first-queue.md) for an example that adds a new change, then use the [engine map](../../docs/engine-map.md) and [Swift agent guide](AGENTS.md) to find Swift's implementation and checks.
