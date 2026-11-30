# Maxxing dashboard

A read-only page showing what the Maxxing runners on this machine are doing, including the campaign lanes, each goal's state, the latest driver output, and recent landings on local `main`. The server and the page are both TypeScript and use only Node built-ins, so there is no install or build step.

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
- **Landings.** The twelve most recent commits on the current branch that carry a `Goal-Id` trailer.
- **Lanes.** Every directory under `implementations/<language>/bin/` that contains `lane.json`. The [campaign driver](../campaign/README.md) keeps these files there:

  | File | Used for |
  | --- | --- |
  | `lane.json` | Runner command, builder model and effort, `maxRounds`, `maxCalls` |
  | `backlog.json` | Ordered goals with `id`, `title`, and `language` |
  | `status.json` | `calls` so far, and per goal `state` (`landed`, `parked`, or `waiting`), `rounds`, and `commit` |
  | `drive.log` | The last 14 lines are shown |

  A lane counts as running while the process recorded in its `driver.pid` is a live `drive.ts`. Its first unfinished goal is shown as running.

Before anything leaves the machine, the server shortens your home directory to `~` and cuts each line to 320 characters. It does not read evidence, diffs, review text, provider output, or credentials. Each snapshot is reused for one second, so extra viewers do not add Git reads.

## Files

- [`server.ts`](server.ts) parses the options and serves the three routes.
- [`status.ts`](status.ts) collects the snapshot and defines its types.
- [`app.ts`](app.ts) renders the snapshot in the browser using the same types.
- [`index.html`](index.html) holds the page shell and styles.
