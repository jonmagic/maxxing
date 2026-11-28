# Swift implementation

Follow the [Swift agent guide](AGENTS.md) for implementation-specific checks and boundaries.

The native Swift executable was bootstrapped by the C# Maxxing queue. The landing ran the Swift compiler and native Git fixture inside the workspace sandbox, passed independent review, and reran health checks before updating the isolated target ref.

Build and run from the repository root using the macOS Command Line Tools:

```sh
mkdir -p implementations/swift/bin
/Library/Developer/CommandLineTools/usr/bin/swiftc \
  -sdk /Library/Developer/CommandLineTools/SDKs/MacOSX.sdk \
  implementations/swift/src/Maxxing/*.swift \
  -o implementations/swift/bin/maxxing-swift
implementations/swift/bin/maxxing-swift selfcheck
```
