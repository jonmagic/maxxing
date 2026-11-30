# Campaign driver

- Read the [driver README](README.md) and the [root guide](../AGENTS.md). Keep the driver in this folder and its lanes under an implementation's ignored `bin/`.
- Use the installed Node runtime with erasable TypeScript syntax and built-in modules only. Keep each file under 300 lines.
- Never run candidate code here. Formatting and parsing a scratch copy is the limit. Building, checks, review and landing belong to the runner.
- Leave the runner's contract, gate and review rules alone. Change them through a goal that the runner lands.
- After a change, run `node campaign/drive.ts selfcheck` and `node --no-warnings --experimental-vm-modules campaign/syntax.ts campaign`, then drive one real goal before relying on it.
