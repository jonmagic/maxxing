# Swift implementation

Follow the [Swift agent guide](AGENTS.md) for implementation-specific checks and boundaries.

The native Swift executable was bootstrapped by the C# Maxxing queue. The landing ran the Swift compiler and native Git fixture inside the workspace sandbox, passed independent review, and reran health checks before updating the isolated target ref.

In the pilot, the native Swift queue then landed its own help alias at `ff98a5f`. The rebuilt runner recognized the landing on replay. That queue also landed the Ruby entry point and its native queue before handing execution to Ruby.

Build and run from the repository root using the macOS Command Line Tools:

```sh
bash implementations/swift/build.sh implementations/swift/src/Maxxing implementations/swift/bin/maxxing-swift
implementations/swift/bin/maxxing-swift selfcheck
```
