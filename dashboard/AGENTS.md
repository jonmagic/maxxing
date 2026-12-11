# Dashboard

- Read the [dashboard README](README.md) and the [root guide](../AGENTS.md). Keep the server, the status collector, the actions and the browser code in this folder.
- Use the installed Node runtime with erasable TypeScript syntax and built-in modules only. The browser runs `app.ts` with its types erased, so share types with `import type` and keep runtime imports out of it.
- Keep the server read-only by default. Without `--allow-pause-resume` or `--allow-task-actions`, refuse every `POST`. Steering only writes the documented state files in `actions.ts`, behind the per-process `X-Maxxing-Token`, and never runs a queue, a provider or candidate code.
- Bound and tidy everything that leaves the machine. Leave evidence, diffs, review text, raw provider output, prompts and credentials out of the snapshot, the detail view and event data. Show only fixed failure categories, and render values as text, never HTML.
- A broken target must degrade only its own card. Show fixed error messages, never paths or Git output.
- After a change, run `node dashboard/server.ts --once` and `node --test dashboard/status.test.ts`, start the server on a spare port, and load `/`, `/app.js`, `/status.json` and `/events`.
