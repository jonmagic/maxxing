# Swift queue fixtures

- Read the [Swift guide](../AGENTS.md). Run these fixtures through `implementations/swift/verify-queue.sh` against the compiled native runner.
- Keep fixture provider replies deterministic and use disposable repositories and state directories. Run fixture CLIs without live provider credentials.
- Assert real exit codes, exact stdout, stored Git bytes, and unchanged refs on failure. Keep the fixture provider configuration local to the integration harness.
