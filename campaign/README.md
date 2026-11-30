# Campaign driver

An operator tool that keeps one lane of goals moving through a Maxxing runner. For each goal, it asks Copilot for a candidate, hands that candidate to the runner as a recorded proposal, and turns a gate failure or review rejection into the next repair round. The runner still owns every gate, independent review, health check, and landing, and the driver never runs candidate code.

This driver is a temporary stand-in for the planner, tool-using builder, and retry ladder that the implementations do not have yet. It works with the TypeScript runner, which lands TypeScript and Go goals.

## Check it

From the repository root with Node 26:

```sh
node campaign/drive.ts selfcheck
```

Look for `selfcheck passed`. The selfcheck runs without a provider, runner, or Git repository.

## Run a lane

A lane is a directory under `implementations/typescript/bin/`, which Git ignores. Create one, add `lane.json` and `backlog.json`, and start the driver.

```sh
node --disable-warning=ExperimentalWarning campaign/drive.ts implementations/typescript/bin/LANE
```

Replace `LANE` with your directory name. The driver logs each step to the terminal and to `drive.log`, and keeps its process ID in `driver.pid` while it runs. Add `--detach` after the directory to start it in the background in its own session, so it keeps running after the terminal or agent that launched it exits. Its output then goes to `driver.out` in the lane. It exits with status 0 when every goal has landed and 1 otherwise. Leave the branch alone while a lane runs, because the driver fast-forwards it after each landing.

`lane.json` holds the settings:

| Field | Meaning |
| --- | --- |
| `repo` | Absolute path of this checkout |
| `runner` | Command that starts the runner, such as `["/opt/homebrew/bin/node", "--no-addons", "implementations/typescript/src/Maxxing/main.ts"]` |
| `copilot` | Absolute path of the Copilot CLI |
| `builder` | `model` and `effort` for the driver's own Copilot calls |
| `queue` | The runner's queue settings without `goals`. `copilotBuilder.model` must equal `builder.model`, and the reviewer must be a different model |
| `instructions` | Opening text for every builder prompt, covering the language conventions and what the gate allows |
| `guides` | Repository files to include in every builder prompt |
| `precheck` | Optional `root`, `format`, `check`, and `env`. The driver formats and parses a scratch copy before spending a runner round |
| `languages` | Optional per-language `instructions`, `guides`, and `precheck`, keyed by a goal's `language`, for a lane that mixes languages |
| `maxRounds`, `maxCalls` | Rounds per goal and Copilot calls per lane |
| `maxCandidateBytes` | Largest total size of changed files to submit. Defaults to 48000 |
| `maxNewFileLines` | Longest new file to submit. Defaults to 450 |

`backlog.json` is an ordered list of briefs. Each brief has the fields of a goal contract (`id`, `ambitionId`, `title`, `language`, `editableFiles`, `contextFiles`, `checks`) and either a finished `body` or an `intent` for the driver to draft the body from. `references` lists files to show the builder in full. `signatures` lists files to show as declarations only. `dependsOn` lists goals that must land first.

## What happens to a goal

1. The driver skips a goal whose `Goal-Id` trailer is already on the branch.
2. Without a `body`, it asks Copilot to draft one from the intent and the references, and saves it as `goals/ID/body.txt`.
3. It seeds a dedicated bare target at the branch tip, or reuses the current one.
4. Each round asks Copilot for whole files or targeted edits and applies them to the candidate. The precheck then formats and parses a scratch copy.
5. The driver submits the candidate to the runner through a `copilot` stand-in on `PATH`. The stand-in replays the recorded proposal for the builder model and passes the reviewer through to the real CLI.
6. After a landing, it runs the queue again with both provider commands disabled, confirms the branch did not move, and fast-forwards the checkout.
7. After a rejection, the gate output or the reviewer's reason becomes the next round's diagnostic. A goal that uses all its rounds is parked. The driver moves on to the next goal, and a goal whose `dependsOn` has not landed waits. To retry a parked goal, reset its entry in `status.json`.

After a review rejection, the builder can return a corrected contract body if a sentence was written more broadly than the reference. The driver keeps the previous text as `goals/ID/body.N.before.txt`, so read those before trusting a landing.

## Limits

- The stand-in reads the TypeScript runner's builder prompt. Other runners need their own.
- The runner reports every provider failure as "Native inference failed". The driver checks that the stand-in starts before each submission, retries the same candidate twice when the runner's provider call fails, and then stops without charging the goal a round.
- The Copilot CLI redacts text that looks like `PWD=value` or `PASSWORD=value` in a reply with `******`. Every prompt tells the model to write those strings another way, and the driver discards any contract draft or builder reply that would put the redaction marker into a contract or candidate.
- `maxCandidateBytes` exists because the TypeScript runner sends its reviewer at most 72000 bytes of contract, diff, and check output. A candidate over either size limit goes back to the builder with the numbers.
- Keep size limits out of contract bodies, since the reviewer enforces any limit a contract states.
- The reviewer rejects any sentence in a contract that the code does not satisfy, so keep goal bodies focused on observable behavior and scope each rule to the exact case it covers.
- Go checks run without fork, file access, or network, so their fixtures must work in memory.

## Files

- [`drive.ts`](drive.ts) runs the loop for each goal and holds the selfcheck.
- [`lane.ts`](lane.ts) defines the lane types and the Git helpers.
- [`prompts.ts`](prompts.ts) builds the contract-draft and builder prompts.
- [`provider.ts`](provider.ts) makes one tool-free Copilot call.
- [`reply.ts`](reply.ts) applies a builder reply to the candidate.
- [`runner.ts`](runner.ts) seeds targets, submits candidates, reads evidence, and integrates landings.
- [`shim.ts`](shim.ts) is the `copilot` stand-in.
- [`syntax.ts`](syntax.ts) parses TypeScript files without running them, for a TypeScript lane's precheck.
