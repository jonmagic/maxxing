# Maxxing dashboard

A live page showing what each configured Maxxing target is doing right now, what just landed, and what needs you. It reads engine state and Git directly. It is read-only unless you start it with a steering flag. The server and the page use only Node built-ins, so there is no install or build step.

## Run it

From the repository root with Node 26:

```sh
node --disable-warning=ExperimentalWarning dashboard/server.ts
```

Look for `Maxxing dashboard for <repository> on http://127.0.0.1:6299/ (read only)` and open that address. The page updates itself over a server-sent event stream and falls back to polling every three seconds if the stream drops. If the server restarts, the page reloads so it never mixes versions.

To print one snapshot as JSON and exit:

```sh
node dashboard/server.ts --once
```

For each native `run` or `run-target`, pass the bare repository, the state directory, and the goal source. Repeat `--target` to show more than one project.

```sh
node --disable-warning=ExperimentalWarning dashboard/server.ts --target BARE_REPO STATE_DIRECTORY GOALS
```

`GOALS` is either a JSON queue manifest or a directory of Markdown goals. For a directory, pass the project root (the dashboard looks in `maxxing/goals/`) or the goals directory itself. Each `.md` file is a goal: simple frontmatter (`id`, `title`, `dependsOn` as `key: value`, an indented `- item` list, or `[a, b]`) followed by the body. Without an `id`, the file name is the goal ID. At most 256 files of 128 KiB each are read.

The flag in the first command hides Node's notice that `stripTypeScriptTypes` is experimental. The server uses that function to serve [`app.ts`](app.ts) to the browser with its types erased.

## What the page shows

- **Summary strip.** Active engines, landed goals, first-try rate, how many items need you, and the connection state.
- **Needs you.** Escalated goals, parked goals, and candidates waiting for approval across every target. Five show at once, with a toggle for the rest. Inspect opens a drawer with the escalation's attempts, suggested actions, and recent events for that goal.
- **One card per project.**
  - *Now & next* shows the running attempt (goal, phase, strategy, provider and model, a live elapsed clock), or why nothing is running: paused, draining, provider backoff with a countdown, a stale attempt, waiting for you, or idle. It also lists the next ready goals.
  - *Recent ships* shows landed commits with a first-try mark, short SHA, subject, and age.
  - *Velocity & friction* shows the first-try rate, a breakdown of failure categories, and provider health.
  - *Recent activity* and *Goals* are collapsed lists.
- **Per-target errors.** If one target's manifest, repository, or state is missing, corrupt, or slow, only its card shows a short fixed error. Other targets and `/status.json` keep working.

An engine is shown as *active* only while the process recorded in `active-attempt.json` still exists. If it is gone, the card says *stale* instead of claiming work is running.

## Which goals count as landed

A goal landed when a commit on the target's `main` carries its `Goal-Id`. If that commit also carries a `Contract-Hash`, the hash must match the goal's current contract; commits without one (older engines) match by `Goal-Id` alone. Editing a goal under the same ID therefore shows it as ready again, marked as revised, instead of falsely landed. A goal may name its hash with `contractHash`; otherwise the dashboard accepts the hash forms the native engines compute (the canonical goal fields, the goal JSON, or for Markdown the file or body text). An engine `Rollback-Of` removes a landing. A plain human revert does not.

## Engine files it reads

Inside each target's state directory, all optional and read without following symlinks, size-limited, and tolerant of corrupt content:

- `active-attempt.json`, `paused.json`, `drain.json`, `provider-health.json`
- `escalations/<goal>.json`, `dismissed/`, `retry-requests/`, `approvals/`
- the last 64 KiB (at most 100 events) of `events.jsonl`, showing the latest twenty
- `admitted.json` and `failures.json` for goal order and failure counts

Pending approvals come from an `approval.requested` event with `goalId`, `attemptId`, and `commit`. A later `approval.decided`, `approval.cancelled`, landing, or dashboard approve or reject, or an existing `approvals/<goal>.json`, clears it.

Failure reasons are one of a fixed list of categories, never raw provider output, prompts, or credentials. The page renders every value as text, not HTML. Landed goals do not show stale failure reasons.

## Routes

| Route | Purpose |
| --- | --- |
| `GET /` and `GET /app.js` | The page and its script. |
| `GET /status.json` | The snapshot: `serverId`, `generatedAt`, a `triage` summary, and per-target `engine`, `stats`, `needsYou`, and `goals`. |
| `GET /events` | Server-sent events. `hello` carries the `serverId`; `snapshot` carries the same body as `/status.json` whenever watched state or Git refs change. A fifteen-second keepalive and a five-second fallback check run only while someone is connected, and at most 32 viewers are accepted. |
| `GET /api/detail?target=ID&goal=GOAL` | A bounded detail view. `ID` must be a configured target (its name, from `--target`) and `GOAL` a known goal. Anything else is refused. |
| `POST /api/actions/<name>` | Steering, only when enabled. |

## Steering (off by default)

Without a flag, every `POST` is refused with 403 and the page shows no buttons.

- `--allow-pause-resume` enables `pause`, `resume`, and `drain`. They write or remove `paused.json` and `drain.json` atomically. Resume removes both.
- `--allow-task-actions` enables `retry` (optional guidance, at most 500 characters, which also clears a dismissal), `dismiss`, `approve`, and `reject` (feedback required).

```sh
node --disable-warning=ExperimentalWarning dashboard/server.ts --allow-pause-resume --allow-task-actions --target BARE_REPO STATE_DIRECTORY GOALS
```

Safety boundaries:

- Each process creates a random token and puts it only in the page it serves to a loopback viewer (or the `--host` address). Every action must send it in `X-Maxxing-Token`. It is never logged or written to disk, and a new token is made on each start.
- Requests must be JSON under 8 KiB, with an `Origin` that matches the `Host`.
- Every action names a configured target and a goal from the current snapshot. `approve` and `reject` must repeat the pending `expectedAttemptId` and `expectedCommit`; if they differ, the answer is 409 and nothing is written. A decision file is never overwritten.
- Files are written with mode 0600 into state subdirectories that are checked not to be symlinks. Text is reduced to one bounded plain line.
- Each success appends an `action.applied` event to `events.jsonl`.
- The dashboard never runs a queue, provider, or candidate code. The engine decides when to act on these files.

Anyone who can reach the page on a shared address can use the token, so enable steering only on loopback or a private proxy you trust.

## Reach it from other devices

The server listens on loopback unless you say otherwise. Two ways to share it:

- **Tailscale.** Keep the server on loopback and let Tailscale proxy to it. Devices on your tailnet get HTTPS and nothing else on your network can connect. Pass the mount path as `--base` so the page loads its script from under that path.

  ```sh
  node --disable-warning=ExperimentalWarning dashboard/server.ts --base /maxxing
  tailscale serve --bg --set-path /maxxing http://127.0.0.1:6299
  ```

  Open `https://<machine>.<tailnet>.ts.net/maxxing`. Other paths you already serve stay as they are. To remove only this route, run `tailscale serve --https=443 --set-path /maxxing off`. The shorter `tailscale serve --https=443 off` that Tailscale prints turns off every path on that port.

- **Local network.** Pass `--host 0.0.0.0` to accept connections on every interface. Anyone on the network can then read the page. With the macOS firewall on, requests to Homebrew's `node` connect and then hang until you allow it under System Settings > Network > Firewall > Options.

`--port NUMBER` changes the port from 6299. With steering enabled, the token is only given to pages requested through `127.0.0.1`, `localhost`, `[::1]`, or the exact `--host` address, so a proxied page is read-only.

## Privacy

The server shortens your home directory to `~`, bounds and redacts displayed strings, and returns only the fields above. It does not read evidence, diffs, review files, provider output, or credentials. The dashboard can still show goal titles, escalation reasons, and the checkout tip's subject, so share it only with people allowed to see them. Each snapshot is reused for one second.

## Files

- [`server.ts`](server.ts) parses the options and starts the server.
- [`http.ts`](http.ts) serves the routes, the event stream, and the watchers.
- [`actions.ts`](actions.ts) validates and applies the opt-in steering actions.
- [`status.ts`](status.ts) collects the snapshot and defines its types.
- [`app.ts`](app.ts) renders the snapshot in the browser using the same types.
- [`index.html`](index.html) holds the page shell and styles.
- [`status.test.ts`](status.test.ts) holds the tests. Run it with `node --test dashboard/status.test.ts`.
