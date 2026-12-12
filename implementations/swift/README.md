# Swift implementation

Use macOS with the Command Line Tools. Build from the root of the checkout, then run the local selfcheck with fixture providers.

```sh
bash implementations/swift/build.sh implementations/swift/src/Maxxing implementations/swift/bin/maxxing-swift
implementations/swift/bin/maxxing-swift selfcheck
```

Look for `selfcheck passed`. The check covers the Swift Git fixture, provider routing, sandbox isolation, and process cleanup.

`Package.swift` exists for GitHub CodeQL Swift autobuild; `build.sh` remains the normal build path. The package preserves the `MaxxingRuntime` and `MaxxingDispatch` boundary from `build.sh`, targets macOS 15 or newer, and can be built and selfchecked from the repository root with `swift build --package-path implementations/swift` and `implementations/swift/.build/debug/maxxing-swift selfcheck`. Compiling the package alone does not prove CodeQL extraction or recurring scanning coverage until a GitHub code scanning run succeeds.

Run the full queue fixture from the repository root to check landing and recovery without an AI account. It uses disposable repositories, local provider scripts, and the Command Line Tools copy of LLDB to stop the queue after Git advances `main`.

```sh
/usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C /bin/sh implementations/swift/verify-queue.sh \
  "$PWD/implementations/swift/bin/maxxing-swift"
```

Look for `PASS SwiftQueueReplayAfterStateLoss`, `PASS SwiftQueueNegativeReview`, and `PASS SwiftQueueAbruptRefAdvanceReplay`.

For live work, use a dedicated local bare Git target with committed Swift source, its separate state directory, a Swift queue manifest, and authenticated provider CLIs for the selected routes. Replace the three placeholders with your paths.

```sh
implementations/swift/bin/maxxing-swift run-queue BARE_TARGET STATE_DIRECTORY QUEUE_JSON
```

To check the target without a provider or state directory, pass the bare repository path to `status`. It prints `main <commit-id>`.

```sh
implementations/swift/bin/maxxing-swift status BARE_TARGET
```

The [Swift self-build contract](goals/self-host.json) records the help alias that landed at `ff98a5f` in the pilot. The rebuilt runner recognized the change on replay. Follow the [first queue walkthrough](../../docs/first-queue.md) for an example that adds a new change, then use the [engine map](../../docs/engine-map.md) and [Swift agent guide](AGENTS.md) to find Swift's implementation and checks.
