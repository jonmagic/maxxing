# Ruby implementation

The Swift pilot landed the Ruby entry point after an independent review and a sandboxed health check. Verify it from the repository root with the macOS system Ruby.

```sh
/usr/bin/ruby --disable=gems -c implementations/ruby/src/Maxxing/main.rb
/usr/bin/ruby --disable=gems implementations/ruby/src/Maxxing/main.rb selfcheck
```

The Ruby [agent guide](AGENTS.md) covers source layout and fixture boundaries.

The Swift engine landed the [adapter contracts](goals/bootstrap.json) and the [native engine contracts](goals/engine.json) in the pilot. The Ruby queue then landed its own [help alias](goals/self-host.json) at `76f3b98` after independent review and sandboxed verification. The rebuilt Ruby runner passed selfcheck and replayed the contract with the branch still at that commit.

The Ruby engine landed the [TypeScript verifier and profile](goals/typescript-handoff.json) at `2bf6f20` and `be31d7c`. It then landed the [TypeScript entry point](../typescript/goals/bootstrap.json) at `610fa2a` using that verification path. Ruby is running the remaining [TypeScript engine contracts](../typescript/goals/engine.json) before handoff.
