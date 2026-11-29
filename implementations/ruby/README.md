# Ruby implementation

The Swift engine is preparing the Ruby bootstrap. Once the Ruby entry point lands, verify it from the repository root with the macOS system Ruby.

```sh
/usr/bin/ruby --disable=gems -c implementations/ruby/src/Maxxing/main.rb
/usr/bin/ruby --disable=gems implementations/ruby/src/Maxxing/main.rb selfcheck
```

The Ruby [agent guide](AGENTS.md) covers source layout and fixture boundaries.

The Swift engine runs the [adapter contracts](goals/bootstrap.json) and the [native engine contracts](goals/engine.json) against the dedicated pilot repository. Ruby takes over after its own queue lands a verified change to Ruby source.
