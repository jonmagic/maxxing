# TypeScript implementation

Run the entry point from the repository root on Apple Silicon macOS with Xcode Command Line Tools, Homebrew Node 26, `sandbox-exec`, and `hdiutil`.

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts selfcheck
```

Look for `selfcheck passed`. The selfcheck uses temporary Git repositories and local fixture providers, so it needs no AI account. It lands a one-file change through the real queue, confirms that malformed and negative reviews leave `main` in place, and replays after an abrupt shutdown and after removing local state. The queue's nested health check runs only the small Git fixture inside its sandbox.

Run the syntax verifier below when changing TypeScript source.

```sh
node --no-addons --experimental-vm-modules --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { stripTypeScriptTypes } from "node:module";
  import { TextDecoder } from "node:util";
  import { SourceTextModule } from "node:vm";
  const source = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(0));
  new SourceTextModule(stripTypeScriptTypes(source, { mode: "strip" }));
' < implementations/typescript/src/Maxxing/main.ts
```

For live queues, use a dedicated local bare repository with committed TypeScript source, a single `main` branch and empty hook and info directories. Use `--template=''` when creating the target. The native adapters use Homebrew Node and the macOS `lockf` utility. Make the provider CLIs for the selected routes available on PATH with their logins.

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts run-queue BARE_TARGET STATE_DIRECTORY QUEUE_JSON
```

Replace the three placeholders with your paths. For the basic queue and evidence workflow, follow the [first queue walkthrough](../../docs/first-queue.md). Use the [engine map](../../docs/engine-map.md) to find the TypeScript adapters and the [TypeScript agent guide](AGENTS.md) for source layout and fixture boundaries.

## Check the local target

Pass the absolute path of your dedicated bare target to see its full `main` commit ID. This works without provider credentials or a state directory. If you need a target, copy the committed `main` branch into a disposable bare repository.

```sh
umask 077
demo="$(mktemp -d "${TMPDIR:-/tmp}/maxxing-typescript.XXXXXX")"
demo="$(cd "$demo" && pwd -P)"
target="$demo/target.git"
git init --bare --template='' --initial-branch=main "$target"
git -C "$target" -c maintenance.auto=false \
  fetch --no-tags --no-write-fetch-head "$PWD" refs/heads/main:refs/heads/main
```

Disabling automatic maintenance for this fetch keeps `objects/info` empty during setup. The TypeScript adapter checks the target's on-disk layout before it reads `main` or starts a queue.

```sh
node --no-addons implementations/typescript/src/Maxxing/main.ts status "$target"
```

Look for one line in the form `main <commit-id>`.

## Bootstrapping history

Ruby landed the [TypeScript entry point](goals/bootstrap.json) at `610fa2a` and the [native engine](goals/engine.json) at `ecbc7f8`. The native TypeScript queue landed its own [help alias](goals/self-host.json) at `9335629` with sandboxed checks, independent review, and a fresh health check. The rebuilt runner replayed the goal with the branch still at that commit. The [Go bootstrap queue](goals/go-handoff.json) records the earlier handoff. TypeScript subsequently landed Go's [storage admission and locking](../go/goals/state-lock.json), then [the ledger and attempt receipts](../go/goals/state-followups.json).
