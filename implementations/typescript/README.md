# TypeScript implementation

Ruby is preparing the TypeScript bootstrap. The entry point will use Node's native TypeScript support and built-in modules.

After the entry point lands, check it from the repository root.

```sh
node --experimental-vm-modules --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { stripTypeScriptTypes } from "node:module";
  import { SourceTextModule } from "node:vm";
  new SourceTextModule(stripTypeScriptTypes(readFileSync(0, "utf8"), { mode: "strip" }));
' < implementations/typescript/src/Maxxing/main.ts
node implementations/typescript/src/Maxxing/main.ts selfcheck
```

See the [TypeScript agent guide](AGENTS.md) for source layout and fixture boundaries.
