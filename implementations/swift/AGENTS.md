# Swift implementation

- Read [README.md](README.md) for build commands and the [root guide](../../AGENTS.md) for shared rules.
- Keep Swift code in `src/Maxxing/`, goal manifests in `goals/`, and generated binaries under ignored `bin/`. Use Swift standard libraries and Foundation by default.
- Build with the macOS Command Line Tools. Run the native `selfcheck` before a live campaign. Run `verify-queue.sh` against a compiled runner to exercise the disposable Git landing and replay with fixture providers.
- Keep provider sessions isolated and tool-free. Share the campaign's state directory to preserve the OpenAI allowance across handoffs. Run candidate checks with network access denied and the compiled executable and snapshot read-only.
