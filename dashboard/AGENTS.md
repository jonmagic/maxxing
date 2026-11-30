# Dashboard

- Read the [dashboard README](README.md) and the [root guide](../AGENTS.md). Keep the server, the status collector and the browser code in this folder.
- Use the installed Node runtime with erasable TypeScript syntax and built-in modules only. The browser runs `app.ts` with its types erased, so share types with `import type` and keep runtime imports out of it.
- Keep the server read-only. Answer only `GET` and `HEAD`, read status files and Git, and never run a queue, a provider or candidate code.
- Bound and tidy everything that leaves the machine. Leave evidence, diffs, review text, provider output and credentials out of the snapshot.
- After a change, run `node dashboard/server.ts --once`, start the server, and load `/`, `/app.js` and `/status.json`.
