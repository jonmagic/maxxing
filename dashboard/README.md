# MAXXING dashboard

A live page showing what each configured Maxxing target is doing right now, what just landed, and what needs you. It reads engine state and Git directly. It is read-only unless you start it with a steering flag. The server and the page use only Node built-ins, so there is no install or build step.

## MAXXING machine view

Open the machine view to see what is running, what is waiting and when to switch to the agent. The [operating loops](../docs/operating-loops.md) explain the cadence, permissions and checks.

```sh
node --disable-warning=ExperimentalWarning dashboard/server.ts --portfolio "$HOME/.local/state/maxxing/portfolio"
```

Open `http://127.0.0.1:6299/`. Add `--once` to print the same limited JSON projection. This mode requires an existing portfolio. It never enrolls a worker, starts an engine, contacts GitHub, or accepts steering. It requires IPv4 loopback and rejects `--target` and both steering flags. For an existing authenticated private reverse proxy use `--base /maxxing --viewer-host HOSTNAME` with the exact proxy hostname. Restrict the proxy itself to authorized viewers. A Host check alone does not authenticate a viewer.

- **Needs you** lists launchers that need inspection, pending approvals, held proposals, planning blocked by escalations and an explicit Photos automation denial. **Operations** lists setup, recovery and missing signals. A parked goal with no waiting dependencies stays in the project details. It still counts as unfinished. Project details show up to four parked goals with fixed failure labels when available. Resolved escalations do not consume the 20 detail reads. The view flags partial results if the history exceeds a read or display limit. Parked goals need authorization for a retry. The worker can stop new planning when too many goals are parked.
- Each refresh reconciles the current engine files, Git landings and worker reports. T3 and MAXXING use the same native actions. A decision must match the goal, attempt and commit. A valid retry moves the work back to the queue, and an unrelated or malformed action cannot clear a decision. The next successful background photo check clears the access warning. Closing a conversation has no effect on engine state.
- **Top panel.** Planning shows the number of projects with automatic planning. Pending handoffs are identified separately. Older workers show the last supervisor visit. The worker needs a live PID and a dispatch report less than 90 seconds old. The gauge shows live jobs against the configured ceiling. When the worker reports a lower admission limit, the gauge shows it separately. A limit of zero pauses new admissions. Projects waiting for resources show the reason and recheck automatically. Local work can occupy the machine exclusively. The queue counts individual waiting tickets, including multiple requests for one project. Unassisted shows the share of local engine landings over 24 hours with matching planner, builder, checks, independent review, health and autonomous worker records and no recorded intervention since admission. The coverage count identifies how many projects supplied evidence.
- **Project tracks.** Plan, Build, Check, Review, Health and Land show the local loop. The highlighted stage reflects current evidence. “Launcher active” with no highlighted stage means a process holds capacity without an active attempt, as can happen during preflight or cleanup. Supplied goals can skip Plan. Repairs return to Build, approvals wait at Review, and rollback appears at Land. Health distinguishes the starting revision from the candidate. The return arrow leads back to selection. A build waiting on the rolling allowance shows the next available time when the engine reports it. The status beside it identifies queue waits, planning rest, automatic rechecks and separate local jobs. Green indicates activity, blue a wait and amber a decision, stop or rollback.
- **Project details.** Select a project for ready work, queue positions, last local landing, process, open questions and the last GitHub report. Publication is separate. A reported push cannot establish that today's latest change is on the remote.
- **Research during planning.** A project with read-only exploration enabled can save an untested hypothesis when it has evidence for a new direction but no justified build. The machine view reports this under Plan. A hypothesis uses a planning pass and grants no extra attempts, permissions or landing credit. Evidence stays in the project's private `state/experiments/hypotheses/` directory.
- **Planning results.** The event list distinguishes proposed work, an empty pass and a saved research lead. A planning cooldown rechecks automatically. Rest waits for new work, a revision or a change of direction. Held proposals are separate from parked attempts. Expand the project to see how many were held because their source files exceeded the admission limit. Other eligible goals can still run.
- **Freshness.** An attempt needs a live PID and a heartbeat less than 35 seconds old. A local or live slot needs a recent sample and both owner and child processes. Worker selection alone never animates a build. The event stream checks every five seconds, falls back to polling and stops motion after 18 seconds without a fresh snapshot or confirmation. Reduced motion is honored on load. The motion switch affects only this page.

The supervisor and machine view share an owner-only `projects.json` in the private portfolio root. Keep the root directory owner-only too. Use the MAXXING skill’s `projects.py add` and `remove` commands to change membership. Registration grants no worker or release authority. Each refresh rereads the registry in order. Changing membership requires no server restart. Unlisted directories stay private. A missing or invalid registry makes the view unavailable.

```json
[{"slug":"example-app","name":"Example App"}]
```

Use a regular file (mode 0600, no links, at most 16 KiB) with up to 32 entries. Each entry has exactly two fields. The unique `slug` is up to 64 lowercase ASCII letters and digits separated by single hyphens, starting with a letter. Reserved slugs are `dispatch`, `waiting`, `supervision`, `feedback`, `conversation`, `constructor` and `prototype`. The public label `name` starts with an ASCII letter or digit and allows letters, digits, spaces, periods, underscores and hyphens, up to 64 characters with no trailing spaces.

The collector expects each registered directory to contain `target.git`, `state` and `steering/.maxxing/goals`. A live enrollment with a discovery digest counts toward automatic planning even during an assigned batch. When the worker reports MAXXING as supervised, the view reads its goals from `supervised/steering/.maxxing/goals`. A finite queue whose latest landing matches the live main ref and has advanced past its enrolled base shows verification pending. A live launcher with no active attempt and no engine event for 15 minutes since admission calls for inspection. Neither signal depends on a scheduled visit. It reads hold markers, dispatch status, one sample per configured slot, waiting filenames and the bounded tail of the admissions journal. On macOS it requests only process group IDs and short executable names for a confirmed slot and maps recognized tools to fixed labels. Missing tool names leave the job type visible. It inspects recent visit records for timestamps, pending counts and fixed GitHub dispositions. Visit text, paths, PIDs, prompts, media, command lines, model output and feedback stay off the wire. Project names, goal IDs, short landing IDs and timings remain visible. This view has no detail API. Keep it private.

### Read delivery status

For supervised MAXXING, project details show each outstanding goal, its age, private revision, destination, stage, last attempted action, blocking reason and next action. The viewer compares the bounded operator report with the actual private tip. A missing report or one older than ten minutes cannot establish delivery. A main integration can have a different commit ID from its audit landing. Only an approval or policy decision goes to **Needs you**. See [the delivery trace and recovery procedure](../docs/delivery.md).

### Read work ownership

Expand a project to see planned, supplied and unknown origins, recorded actions and separate T3 implementation and integration counts. A supplied goal can still be built entirely by the engine. A T3 integration of an engine change is a separate step. Counts exclude conversation time and unrecorded activity. Missing journals leave attribution unavailable. Photo check status reports local and shared availability separately.

### Link a blocker to T3

The operator can put an optional owner-only `viewer-threads.json` in the private portfolio root. Each registered slug maps to an object with `title`, `environmentId` and `threadId` from T3's thread list. Use the original IDs without decoding them. Assign the portfolio supervisor to `maxxing` and the current project conversations to the other keys. Update these mappings when ownership changes.

The banner links each alert to its configured conversation. The supervisor handles missing worker signals and any project without its own link. Expand a project for its conversation even when work is moving. Search T3 for the linked title if your device cannot open the link.

Titles and IDs are visible to dashboard viewers. Keep this file outside Git. The viewer constructs links only to `https://app.t3.codes/threads/` and never reads transcripts or submits a decision. Missing or invalid entries leave the status usable.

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

`GOALS` is either a JSON queue manifest or a directory of Markdown goals. Pass the goals directory itself to use the same path as the engine and CLI, or pass the project root to look in `.maxxing/goals/` or the older `maxxing/goals/`. A goal is a Markdown body with optional frontmatter. Without an `id`, the file name supplies it. The dashboard reads at most 256 files of up to 256 KiB each.

The flag in the first command hides Node's notice that `stripTypeScriptTypes` is experimental. The server uses that function to serve [`app.ts`](app.ts) to the browser with its types erased.

## What the standard target page shows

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

A goal landed when a commit on the target's `main` carries its `Goal-Id` and a matching `Contract-Hash`; older commits without a hash match by ID alone. The engine, CLI, and dashboard use the same hash code for JSON and Markdown. Editing the Markdown contract reopens the goal; changing only its priority or dependency order does not. An engine `Rollback-Of` removes a landing. A plain human revert does not.

## Engine files it reads

Inside each target's state directory, all optional and read without following symlinks, size-limited, and tolerant of corrupt content:

- `active-attempt.json`, `paused.json`, `drain.json`, `provider-health.json`
- `escalations/<goal>.json`, `dismissed/`, `retry-requests/`, `approvals/`
- the last 64 KiB (at most 100 events) of `events.jsonl`, showing the latest twenty
- `admitted.json` and `failures.json` for goal order and failure counts

Pending approvals come from an `approval.requested` event with `goalId`, `attemptId`, and the full commit SHA. A matching `approval.decided` or `approval.cancelled` closes the request. While a decision file is queued, the dashboard hides the buttons; a stale decision does not close the current request.

Failure reasons are one of a fixed list of categories, never raw provider output, prompts, or credentials. The page renders every value as text, not HTML. Landed goals do not show stale failure reasons.

## Routes

| Route | Purpose |
| --- | --- |
| `GET /` and `GET /app.js` | The page and its script. |
| `GET /status.json` | The snapshot: `serverId`, `generatedAt`, a `triage` summary, and per-target `engine`, `stats`, `needsYou`, and `goals`. |
| `GET /events` | Server-sent events. `hello` carries the `serverId`; `snapshot` carries the same body as `/status.json` whenever watched state or Git refs change. A fifteen-second keepalive and a five-second fallback check run only while someone is connected, and at most 32 viewers are accepted. |
| `GET /api/detail?target=ID&goal=GOAL` | A bounded detail view. `ID` must be a configured target (its name, from `--target`) and `GOAL` a known goal. Anything else is refused. |
| `POST /api/actions/<name>` | Steering, only when enabled. |

## Mission evidence

Each run carries a read-only `mission` projection. Goal keys are `target:goal`, so two targets with the same goal id stay separate. Every source reports a state of `present`, `empty`, `absent`, `malformed`, `oversize`, `symlink`, `unreadable` or `unknown`. `absent` means the instrument or file does not exist, while `empty` means it exists with zero records. `verification` and `experiments` are not read and report `unknown`, never zero.

| Source | Join key | Time | Bound |
| --- | --- | --- | --- |
| Sibling `ambition.md` | target | observed at read | 64 KiB read, 4000 characters shown |
| Sibling `hills.md` | target and kebab-case level-two heading, in file order | observed at read | 64 KiB, 32 hills, 400 characters per section |
| Configured and Markdown goals | target and goal id | observed at read | 256 files of 256 KiB |
| `admitted.json`, `proposals.json`, `planner.json`, `failures.json` | target and goal id | file modified time | 1 MiB |
| `events.jsonl` | target, goal id and attempt id | event time occurred, read time observed | last 64 KiB, 100 events |
| Git trailers (`Goal-Id`, `Contract-Hash`, `Rollback-Of`) | target, goal id and contract hash | commit time occurred | main branch, 1 MiB |

A goal's `hill` link is `linked`, `unresolved` (the label matches no hill, so no parent is invented) or `none`. Missing, oversize, symlinked or malformed steering becomes an entry in `unknowns` and never blocks the rest of the snapshot. Steering and state are never written. Only allowlisted public summaries are exposed, never contracts, prompts, constraints, paths, tokens or provider output.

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
- State changes append an `action.applied` event to `events.jsonl`, using the same writer as the operator CLI.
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

## Phone acceptance

The phone view is read only behind Tailscale Serve at `/maxxing`. The server stays on loopback, assets, status, detail, events and deep links resolve under the `--base` path, and the page declares Add to Home Screen metadata (`viewport-fit=cover`, `apple-mobile-web-app-capable`, title, theme colour) with safe-area padding. There is no manifest, service worker or private offline cache, no public sharing, and no live configuration edits. Hostnames never belong in source or this document.

Automated checks (offline, in-memory, no sockets, Git or network) run with `node --test --test-name-pattern='^(browser|unit:)' dashboard/status.test.ts`. They prove that the default page has no token, controls or write requests, that every `POST` under the prefix is refused with 403, that the opt-in operator page still gets its token only for a local viewer, and that nested navigation, Back and reconnect stay under the prefix. The checks do not measure layout, contrast, text scaling or touch behaviour.

Reproduce each check on the environment named in its row and record the date, device, OS version and a link to evidence kept outside the repository. A check not yet performed stays `pending`. The hill is not complete until the iPhone rows have device evidence collected by the agent.

| Check | Automated DOM | Emulation | iPhone Safari | iPhone Home Screen |
| --- | --- | --- | --- | --- |
| Read-only: no token, controls or writes; POST gives 403 | passed | not applicable | pending | pending |
| Prefix: assets, deep links, status, detail, events | passed | pending | pending | pending |
| Widths 320, 390 and 430 CSS px without clipping or sideways scroll | declarations only | pending | pending | pending |
| 200% text without clipped or overlapping content | declarations only | pending | pending | pending |
| Text and status contrast of at least 4.5:1 | pending | pending | pending | pending |
| Touch targets of at least 44 px | declarations only | pending | pending | pending |
| Visible keyboard or switch focus | declarations only | pending | pending | pending |
| Portrait and landscape with safe areas | declarations only | pending | pending | pending |
| Back keeps context and position | passed | pending | pending | pending |
| Foreground recovery after sleep or lost connection | passed | pending | pending | pending |
| Private access over HTTPS from the tailnet only | not applicable | not applicable | pending | pending |

Walk the six mission questions on the device and link bounded evidence for each. Every row is `pending` until the agent records it.

| Question | Where to answer it | Result | Evidence |
| --- | --- | --- | --- |
| What moved today and is my judgment needed? | Today | pending | pending |
| Where is the ambition along current and next hills to goals? | Projects | pending | pending |
| How many projects are managed? | Today and Projects | pending | pending |
| Which proposed work differs from verified results? | Projects and History | pending | pending |
| Does a capability still survive? | History | pending | pending |
| What hypotheses were tested today and what was decided? | History, Learning | pending | pending |

## Privacy

The server shortens your home directory to `~`, bounds and redacts displayed strings, and returns only the fields above. It does not read evidence, diffs, review files, provider output, or credentials. The dashboard can still show goal titles, escalation reasons, and the checkout tip's subject, so share it only with people allowed to see them. Each snapshot is reused for one second.

## Files

- [`portfolio.ts`](portfolio.ts) collects the read-only machine snapshot for [`machine.html`](machine.html) and [`machine.ts`](machine.ts).
- [`server.ts`](server.ts) parses the options and starts the server.
- [`http.ts`](http.ts) serves the routes, the event stream, and the watchers.
- [`actions.ts`](actions.ts) validates and applies the opt-in steering actions.
- [`status.ts`](status.ts) collects the snapshot and defines its types.
- [`app.ts`](app.ts) renders the snapshot in the browser using the same types.
- [`index.html`](index.html) holds the page shell and styles.
- [`status.test.ts`](status.test.ts) holds the tests. Run it with `node --test dashboard/status.test.ts`.

For supervised delivery, **First obstacle** counts affected changes across destinations. It shows the oldest direct blocker, age, last action, check, owner and next event. A proposal belongs to the delivery operator. Only a policy or approval decision requires owner attention. The private explanation stays in the worker turn. A stale report cannot present a current decision.
