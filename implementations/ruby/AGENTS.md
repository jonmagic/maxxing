# Ruby implementation

- Read the [Ruby README](README.md) and the [root guide](../../AGENTS.md). Keep implementation code in `src/Maxxing/`, goal manifests in `goals/`, and generated files under ignored `bin/`.
- Use the macOS system Ruby with `--disable=gems`. Keep the bootstrap compatible with Ruby 2.6 and use the standard library.
- Run the syntax check and native `selfcheck` from the repository root before handing work to Ruby. Keep Git fixtures in disposable repositories with fixture-local identity and hooks disabled.
- Use argv-based subprocess calls and a clean environment for verification. Keep candidate code away from provider credentials, the Git store, and the shared allowance ledger.
- Create private fixture directories with built-in Ruby methods. The macOS `tmpdir`, `tempfile`, and `fileutils` libraries load `rbconfig`, which runs `uname` outside the fixture's executable allowlist.
