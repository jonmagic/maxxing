import { readFileSync, readdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { SourceTextModule } from 'node:vm';

// Parse every TypeScript file in a directory without running any of it.
// Usage: node --experimental-vm-modules campaign/syntax.ts DIRECTORY
const directory = process.argv[2] ?? '.';
let failed = false;
for (const name of readdirSync(directory).filter(entry => entry.endsWith('.ts')).sort()) {
  try {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(directory, name)));
    new SourceTextModule(stripTypeScriptTypes(source, { mode: 'strip' }), { identifier: name });
  } catch (error) {
    failed = true;
    console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
process.exitCode = failed ? 1 : 0;
