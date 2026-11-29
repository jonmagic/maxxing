# TypeScript implementation

The native Ruby queue landed the [TypeScript entry point](goals/bootstrap.json) at `610fa2a` after sandboxed verification, independent review, and a separate health check. Ruby is building the [native engine](goals/engine.json) before handing off the first [TypeScript self-build](goals/self-host.json).

Run the entry point from the repository root on macOS with the Command Line Tools and Node's native TypeScript support.

```sh
node --no-addons --experimental-vm-modules --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { stripTypeScriptTypes } from "node:module";
  import { TextDecoder } from "node:util";
  import { SourceTextModule } from "node:vm";
  const source = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(0));
  new SourceTextModule(stripTypeScriptTypes(source, { mode: "strip" }));
' < implementations/typescript/src/Maxxing/main.ts
node implementations/typescript/src/Maxxing/main.ts selfcheck
```

See the [TypeScript agent guide](AGENTS.md) for source layout and fixture boundaries.
