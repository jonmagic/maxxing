# Bring Maxxing up to the updated engine guide

The guide update turns lessons from a running continuous software engine into specific proofs. Each Maxxing implementation runs those proofs before taking on more responsibility. The baseline is guide commit `7e7bcf8`, and the requirements below track the changes through `8f2299f`. [Guide comparison](https://github.com/jonmagic/thisistheway.to/compare/7e7bcf8d01c5009d65015541d67b7eda7aa6be41...8f2299f45d4237b10210ab59735c898002079dee)

## Shared goals

| Goal | What a passing run demonstrates |
| --- | --- |
| 1. Reasoned review | For new decisions, require exactly one JSON object with a Boolean `accept` and a nonblank `reason`, in either key order. Missing or duplicate keys, extra text or fields, and wrong types leave the target unchanged. A valid negative verdict and a confirmed provider outage have distinct outcomes. Historical evidence remains readable and replayable. |
| 2. Credential-free end-to-end proof | Exercise the normal engine path in a disposable Git repository with fixture inference, real gates, independent review and local status. A good change lands once. Malformed review leaves the ref unchanged. A simulated crash after ref advance and a separate ledger wipe recover from proven Git evidence without rebuilding. |
| 3. Contracts, fences, and exact landing | Hash versioned behavior and landing authority, with older contracts continuing to replay. Bind checks and reviewer evidence to the base, candidate and policy. Record provenance before health and run health on the committed candidate. Revalidate the goal's generation, fence and policy where the ref advances. Demonstrate safe races, exact owned rollback, and replay-safe charges. |
| 4. Sandboxed live tool use | Give the builder a real inspect, edit, and test loop inside an OS-enforced attempt workspace. Prove containment of credentials, siblings, Git, policy, evidence and ledger, including cancellation. Land and replay a real self-change with a fresh reviewer. |
| 5. Continuous work in one repository | Persist ready, running, and parked goals across restarts. Show that approval, confirmed provider trouble, and interrupted attempts have explicit wake conditions while unrelated work progresses. Bound retries, planner proposals, execution deadlines, and provider spending. Backtest the reviewer against human-labeled evidence and use human approval before unattended handoff. |
| 6. Independent repositories and fleet operation | Run the same executable against an authorized second repository and verify isolation even when both repositories use the same goal ID. Prove peer races, resumable events, sanitized local status when services are offline, and external supervision. Record the full proof matrix before fleet handoff. |

## Run the guide proofs

Translate each shared goal into small native contracts. Each contract names its writable files and a runnable check. Start each turn from a verified Git tip in a dedicated bare target. Run the native selfcheck, let that runner build and independently review the change, then verify the gate and health receipts. Rebuild from the new tip and replay the same goal to confirm the ref stays fixed and the builder and reviewer do no new work. Replay may record a fresh local health receipt. Keep raw provider receipts in local state and record the commit and proof outcome in Git.

The first pass starts with TypeScript, whose review adapter and focused fixture fit one editable file. Ruby follows using its native queue and fixture. C#'s protected selfcheck and Swift's scripted provider need maintainer edits with this protocol change. Rotate through C#, Swift, Ruby, and TypeScript one runnable contract at a time. When a lane fails a check or review, keep it at its last verified tip and move to the next ready lane. Resume the parked lane once the failure has a specific fix.

The first pass sets the OpenAI call allowance to zero. GitHub Copilot supplies the builder and a distinct reviewer model. Each language uses its own disposable target and state for the pilot. Later passes can enable OpenAI when the runners use one shared reservation ledger.

| Runner | First-pass contract or entry condition |
| --- | --- |
| TypeScript | [Reasoned review](../implementations/typescript/goals/guide-review.json) landed and replayed at `3e52a07`. |
| Ruby | [Reasoned review](../implementations/ruby/goals/guide-review.json) landed and replayed at `3001370`. The [comment rejection follow-up](../implementations/ruby/goals/guide-review-comments.json) landed and replayed at `425b8ac`. |
| C# | Reasoned review passed the protected landing selfcheck and historical replay at `a3f0345`. The native [local status contract](../implementations/csharp/goals/guide-status.json) landed and replayed at `af9cf89`. It reports the exact target tip without inference. |
| Swift | [Reasoned review](../implementations/swift/goals/guide-review.json) landed and replayed at `816eecf` after the first attempt stopped during health. |
| Go | [Native landing and cold replay](../implementations/go/README.md#replay-the-self-host-proof) proved on the planner inventory contract. |
| Java, Python | Use the shared goals while bootstrapping. Join the rotation after the native runner proves its own landing and replay. |

The first pass verifies the verdict format. Durable outage parking belongs to the continuous-work goal.

## Local recovery progress

- C# runs accepted and incomplete verdicts through the normal queue path in a [credential-free selfcheck](../implementations/csharp/src/Maxxing/SelfCheckQueue.cs) at `500d31b`. Separate cases interrupt the run after the ref advances but before the attempt receipt, and wipe all local state after a successful landing. Both replay without another model call or ref update. The normal sandbox gate and health check run this fixture with its own inner checks.
- TypeScript landed and replayed the [offline status contract](../implementations/typescript/goals/guide-status.json) at `06ca10d`. Its [credential-free selfcheck](../implementations/typescript/src/Maxxing/queue_fixture.ts) now uses `run-queue` and `status` with real Git and sandboxed gates. It verifies an accepted change, a malformed approval, and an explicit rejection. Separate recovery cases kill the queue after `main` advances and remove the full local state directory after a clean landing. Both restart at the same commit with a fresh replay receipt and without calling either provider. The fixture uses only engine-owned history.
- Ruby's [credential-free selfcheck](../implementations/ruby/src/Maxxing/queue_fixture.rb) exercises real Git, sandboxed gates, the local `status` command, and separate accepted, malformed and negative verdicts. It kills the queue after ref advance in one target and removes local state after a clean landing in another. Both recover at the landed commit without inference or a new attempt. Ruby's replay currently uses matching Git trailers and leaves any existing evidence in place.
- Swift's [credential-free queue verification](../implementations/swift/verify-queue.sh) checks a real landing, malformed and negative reviews, and exact local `status`. It also moves the state directory away after a clean landing and uses LLDB to kill a second queue after Git advances `main`, before the outcome receipt. Both cases replay without calling a provider or changing the ref. Swift records a new `already-landed` outcome on replay.

The C# fixture controls all writes to its target. Run `sh implementations/csharp/verify-recovery.sh` on macOS to kill the real queue process after Git advances the ref. The restart replayed without inference or a ref update. The abandoned worktree was still present, so restart cleanup remains open.

C#, Swift, Ruby, TypeScript and Go recognize previous landings from Git trailers. A disposable C# test confirmed that matching trailers alone can also be recognized as a landing. Recovery from mixed-trust history needs authenticated landing records.

Ruby's native queue landed [TypeScript health compatibility](../implementations/ruby/goals/guide-typescript-health.json) at `fa3db70` with live Copilot build and independent review, then replayed it without provider commands. Its sandboxed verifier passed against both the older TypeScript entry point and the current one. The committed base chooses the matching health command.

## Go state handoff

Run three bounded contracts in order. First admit private queue storage and hold its [canonical lock](../implementations/go/goals/state-lock.json). The first state adapter runs on macOS, where the predecessor runs the Go verifier. The Linux CLI still cross-builds and its state entry point refuses I/O. The existing Go subprocess adapter uses Unix APIs, so Windows is a separate port. Then use the verified lock for [reservation publication and attempt receipts](../implementations/go/goals/state-followups.json), with a separate landing and replay for each. Run the real filesystem check for each boundary before asking for independent review. The executable can join the rotation after the native queue lands and replays a change.

The queue state directory belongs to the local operator. Participating runners use the same lock and keep its file in place while any runner holds it. Each review checks the current contract and rechecks earlier guarantees affected by the diff. A blocked Go contract leaves the other languages free to work on their next guide proof.

TypeScript landed the Go lock contract at `5fb3dca` and replayed it with both provider commands disabled. The [Go lock fixtures](../implementations/go/src/Maxxing/state_lock_fixture_test.go) cover canonical names, replacement and linked files, directory permissions, ACLs read from the held descriptor, and Ruby lock contention.

TypeScript landed the reservation ledger at `af3534e` and attempt receipts at `f0e783c` from recorded proposals. Each had a live Copilot review, a separate health check, and replay with both provider commands disabled. The [Go ledger fixtures](../implementations/go/src/Maxxing/state_ledger_fixture_test.go) check concurrent reservations and reject publication after replacement of the prepared file or held lock. The [Go receipt fixtures](../implementations/go/src/Maxxing/state_receipts_fixture_test.go) check exact binary writes, exclusive creation, teardown, and rejection after case-only renames of a receipt or either directory.

The [TypeScript-built Go dispatcher](https://github.com/jonmagic/maxxing/commit/aacfcc7011056dd36eac0a334a07c18716fe5ebf) ran the [self-host contract](../implementations/go/README.md#replay-the-self-host-proof) on a disposable bare target after a [provider framing fix](https://github.com/jonmagic/maxxing/commit/00d03e0793135eecf45d50acd63c2b3ee034f953). Go [landed the planner correction](https://github.com/jonmagic/maxxing/commit/a100873889d9af82ced941825c119cc86dbec37f) after a sandboxed build and checks, a distinct reviewer model and fresh health. The rebuilt runner replayed against empty state with no credentials or provider executables, leaving the tip unchanged and creating no new attempt. This proves native finite-queue self-hosting, not unattended external delivery.

TypeScript then landed Go's [reviewer boundary, provider transport, and Git object rules](../implementations/go/goals/native-engine.json) at `256f46c`, `c00e288`, and `c0ed395`. Go's review adapter applies the reasoned-verdict rule from the first shared goal. The [native TypeScript loop](../implementations/typescript/README.md#keep-a-repository-moving) owns planning, candidate repair, checks, review, health, and local landing. The [dashboard](../dashboard/README.md) reads its state directly.

Go's transport accepts the numbered answer chunks and placeholder provider metadata that the Copilot CLI emits at medium reasoning effort. TypeScript landed the [same change](../implementations/typescript/goals/guide-reply-chunks.json) to its own parser at `357e6ca`, using Go's adapter as the reference, and replayed it with both provider commands disabled. The C#, Swift, and Ruby parsers have not been checked against chunked replies yet.

Read the [engine map](engine-map.md) to find where each implementation handles the contract, review, and landing. The [first queue walkthrough](first-queue.md) shows how to inspect a real result.

## TypeScript holdout checks

`holdoutChecks` is not implemented. This section records the evidence needed before anyone implements it. Everything under "Future acceptance criteria" is a requirement, not demonstrated behavior.

### Why visible examples are not enough

A builder can pass every example it can see and still fail an unseen case. It may hard-code the visible inputs, special-case their outputs, or fit a narrow pattern that a correct solution would not need. A check the builder can read cannot tell those solutions from a correct one.

### What isolation provides today

Candidate checks run isolated from the network, private state, credentials, target refs, allowance records and supervision history. The sandbox can deny a read outside the workspace and its tool mounts. A gate receipt records termination, exit code and output streams.

### What is missing

- The receipt has no independent record of a denied read. A process can catch the denial and still exit successfully, so a silent denial and a correct run look the same.
- The workspace builder sees its workspace and tool mounts. No trusted per-read denial report exists, so a successful run does not demonstrate containment.
- No holdout directory exists outside the builder's view, so the reading boundary has not been exercised against held-back cases.

### Future acceptance criteria

Before implementing `holdoutChecks`, show each of these with observable evidence:

1. Holdout cases live in an external trusted directory that the builder's workspace and mounts cannot reach.
2. Visible checks run first. Holdouts run only after they pass.
3. A solution that special-cases the visible examples is rejected. The result identifies the failing holdout only by ID, without its input, expected output or contents.
4. A genuinely correct solution passes as a control, so the rejection above is not a blanket failure.
5. A read of the holdout location is denied and detected even when the candidate catches the error and exits successfully. The detection must come from a trusted report, not from the candidate's output.
6. Evidence for holdouts is recorded as SHA-256 digests, never contents.
7. Existing goal hashes are unchanged, and legacy goals replay as before.

Until each item is demonstrated against the actual candidate, treat holdout isolation as unproven. Human approval of that candidate is required before landing.
