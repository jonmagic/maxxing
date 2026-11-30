# Maxxing dashboard

A read-only page showing native TypeScript goals, dependencies, and recent landings for the targets you configure. It reads engine state and Git directly. The server and the page use only Node built-ins, so there is no install or build step.

## Run it

From the repository root with Node 26:

```sh
node --disable-warning=ExperimentalWarning dashboard/server.ts
```

Look for `Maxxing dashboard for <repository> on http://127.0.0.1:6299/` and open that address. The page refreshes every two seconds while its tab is visible.

To print one snapshot as JSON and exit:

```sh
node dashboard/server.ts --once
```

For each native `run` or `run-target`, pass the same bare repository, state directory, and queue manifest to the dashboard. Repeat `--target` to show more than one repository.

```sh
node --disable-warning=ExperimentalWarning dashboard/server.ts --target BARE_REPO STATE_DIRECTORY QUEUE_JSON
```

The flag in the first command hides Node's notice that `stripTypeScriptTypes` is experimental. The server uses that function to serve [`app.ts`](app.ts) to the browser with its types erased.

## Reach it from other devices

The server listens on loopback unless you say otherwise. Two ways to share it:

- **Tailscale.** Keep the server on loopback and let Tailscale proxy to it. Devices on your tailnet get HTTPS and nothing else on your network can connect. Pass the mount path as `--base` so the page loads its script from under that path.

  ```sh
  node --disable-warning=ExperimentalWarning dashboard/server.ts --base /maxxing
  tailscale serve --bg --set-path /maxxing http://127.0.0.1:6299
  ```

  Open `https://<machine>.<tailnet>.ts.net/maxxing`. Other paths you already serve stay as they are. To remove only this route, run `tailscale serve --https=443 --set-path /maxxing off`. The shorter `tailscale serve --https=443 off` that Tailscale prints turns off every path on that port.

- **Local network.** Pass `--host 0.0.0.0` to accept connections on every interface. Anyone on the network can then read the page. With the macOS firewall on, requests to Homebrew's `node` connect and then hang until you allow it under System Settings > Network > Firewall > Options.

`--port NUMBER` changes the port from 6299.

## What it reads

The server only reads. It answers `GET` and `HEAD` for `/`, `/app.js`, and `/status.json`, and rejects other methods and paths.

- **Repository.** The branch, the tip commit, how far it is ahead of its upstream, and the count of uncommitted changes, from Git with optional locks off.
- **Landings.** Up to twelve recent commits on the checkout's current branch and on each configured bare target's `main` that carry a `Goal-Id` trailer. An engine `Rollback-Of` removes that landing from the view. A plain human revert does not.
- **Goals.** The queue manifest and the native state's `admitted.json` supply goal IDs, titles, and dependencies. `failures.json` supplies failure counts and an engine-owned failure category, such as failed checks, rejected review, or stalled repair. Unknown failures direct the operator to private engine state rather than copying arbitrary output into the snapshot. A goal waiting on a prerequisite is marked waiting; two failed runs park it, including a stalled repair parked immediately by the engine. Landed goals do not show stale failure reasons. This is a view of durable state, not a live inference monitor.

The server shortens your home directory to `~`, bounds displayed strings, and only returns the fields listed above. Failure categories come from a fixed list, not raw saved check, reviewer, or provider text, and the browser renders them as text rather than HTML. It does not read evidence, diffs, review files, provider output, or credentials. The dashboard can still show goal titles and the checkout tip's subject, so share it only with people allowed to see them. Each snapshot is reused for one second.

## Files

- [`server.ts`](server.ts) parses the options and serves the three routes.
- [`status.ts`](status.ts) collects the snapshot and defines its types.
- [`app.ts`](app.ts) renders the snapshot in the browser using the same types.
- [`index.html`](index.html) holds the page shell and styles.
