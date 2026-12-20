# How MAXXING keeps working

A goal can be ready while the machine is busy. A worker can be online while a project waits for a decision. A commit can land locally while GitHub still has yesterday's version. To tell those cases apart, follow the work across the loops below.

The TypeScript engine and [dashboard](../dashboard/README.md) ship in this repository. The **MAXXING machine view** is the operator interface for a running portfolio. Its scheduled supervisor, host worker, resource controls and private journal live outside the repository. The timings here describe that installation. Running the [first queue](first-queue.md) starts none of those services.

![Three connected operating loops and the read-only viewer](diagrams/loops.svg)

## When each loop runs

| Loop | Wake condition | What happens |
| --- | --- | --- |
| Conversation | A person asks a question, gives feedback or changes direction | The agent checks current evidence. It records relevant guidance privately, keeping questions distinct from authorization. |
| Supervisor | Scheduled every 30 minutes, including quiet periods | A fresh session checks ownership, progress, stops and feedback for every project. It revisits predictions, looks for opportunities, decides whether to intervene and checks GitHub. A queued visit may start late. |
| Portfolio worker | While signed in, usually 10 seconds between busy checks or 25 seconds between idle checks, plus inspection time | A login service inspects enrolled projects and selects eligible finite queues. It sleeps between checks. The service manager handles restarts. |
| Admission | On a request for capacity, then about every 10 seconds during work | A shared queue checks pressure and leases. Up to three independent live projects may overlap. Local builds, fixtures and simulator jobs take exclusive access. |
| Engine | Once admitted, then after each attempt | A single launch can run several dependent goals. It stops at a wait condition. Selection, a running process and a verified result have different evidence. |
| Recovery | After failure, a cooldown, an operator request or a restart | Classify the failure, try bounded repair if allowed, or park the goal. Unrelated ready work stays eligible. |
| GitHub | At a verified integration or the next supervisor visit | The trusted operator checks the live remote, pushes eligible commits and reads the remote again. A hold or mismatch gets a reason and a next check. |
| Machine view | While open, a snapshot on connection and a refresh check every five seconds | The read-only viewer follows local signals. It can show a prior GitHub observation without contacting GitHub. Closing the page leaves work running. |

The standalone CLI also supports `--watch`. Its ten-minute check and earlier operator wakeups are independent of the supervisor. Use one owner per target. Starting a second watch beside an enrolled worker risks duplicate work.

## Follow one change

1. **Find the next question.** An ambition expresses the outcome, hills group the work, and a goal specifies editable paths, dependencies and checks. The supervisor examines evidence even if every check passed. The optional engine planner can propose bounded contracts when configured with an objective. Operator-managed campaigns can leave it off.
2. **Check authority and capacity.** Compare the reviewed base, driver, settings, steering and attempt history with the enrollment. A change can require a fresh inspection. A project hold reserves work for an operator. Pause, drain, provider limits and an active claim have separate meanings. The worker checks CPU, load, memory, swap, disk, thermal pressure and recent interaction. Pressure can delay a job or reduce its priority. It cannot clear a hold.
3. **Build from a pinned commit.** The engine checks baseline health and uses an isolated snapshot. The builder proposes edits. Deterministic code enforces path rules, protected files, size limits and the check policy. Provider reservations, command deadlines, silence limits and progress watchdogs bound work.
4. **Check and review.** Sandboxed checks run before a separate reviewer sees the actual diff in fresh context. A rejection has a different recovery path from an outage without a verdict. A protected change waits for the exact approval required by policy. Use the agent to discuss a decision. A dashboard signal never grants approval.
5. **Land locally.** Fresh health must pass. Compare-and-swap advances the dedicated target only from the expected base. Git trailers identify the goal, contract and attempt. Private evidence ties them to the candidate diff, checks, review and health. A later replay can recognize the landing. A verified rollback changes what still counts.
6. **Check the result.** Compare the relevant consumer behavior against the baseline. A launch, a green check, a commit and an improvement for someone each answer a different question. A self-change also needs separate runtime verification before replacing a pinned driver.

See the [engine map](engine-map.md) for the source files and the [TypeScript operating commands](../implementations/typescript/README.md#inspect-and-steer-an-engine) for inspection and recovery.

## How opportunities survive a quiet day

At each visit, look for surprises, user friction, repeated work and earlier changes whose effects are still unknown. Compare product observations with engine events. Keep actual use, direct feedback, simulation, inspection and engine evidence distinct. Missing usage data is a gap. It does not establish what people want.

For each project, the visit writer requires either a finding or an explicit quiet or unknown result. A finding carries a stable key, evidence source, observation, smallest useful comparison, a rule that could disprove the idea and the next trigger or measured outcome. Prioritize by impact, recurrence, evidence strength and cost of learning. Record the prediction before intervening.

For example, suppose a provider fails after checks pass and the next attempt rebuilds the same change. Check the exact goal, contract, base, policy and candidate. Replay an unchanged case and a changed-base control in a disposable repository. Fewer rebuilds would help only if every required check and independent verdict still applies. Reusing stale work would disprove the proposal.

Proposed, testing, deferred and inconclusive findings remain in a private index across visits. Only a previously recorded prediction can close as supported or rejected. The writer checks the record's structure. The supervisor evaluates the evidence. For formal engine experiments, register a `hypothesis` first and use `finalize-experiment` with a completed comparison and evidence references. A finding alone cannot dispatch work.

Feedback has a separate lifecycle. The agent records guidance in the relevant project, indexes its ID and category, then checks later visits for a response, deferral or observed result. Share the lesson across projects only after checking each project's evidence. Keep private details local. A supervisor visit never marks a person's catch-up as read.

## Reading the machine

Open the [portfolio view](../dashboard/README.md#maxxing-machine-view) to see each project's queue, build, checks, review, health, local landing and GitHub report. A local operator job can run outside those engine stages, even while new worker launches are held.

| Signal | What to do |
| --- | --- |
| Running | Follow the highlighted stage. A baseline health check can precede a build. Local work uses the separate return track. |
| Waiting | Inspect the project for queue position, selection or provider cooldown. Give automatic waits time to clear. |
| Attention | Follow the [T3 conversation link](../dashboard/README.md#link-a-blocker-to-t3) beside the blocker. Project operators handle their own holds and decisions. The portfolio supervisor handles worker problems. Other goals may still be moving. |
| Idle | Check the last outcome and open opportunities. Add an idea through the agent if a useful direction is missing. |
| Offline or unavailable | Treat the last snapshot as historical. Check the service, process and current receipts before intervening. |

## Which changes reach GitHub?

The portfolio keeps the engine's target, the operator's integration checkout and the GitHub ref separate. The worker never pushes. A trusted operator compares live branch SHAs on every visit, including quiet visits. It checks each commit and its metadata, privacy boundaries and the project's verification requirements before a normal fast-forward push of the exact revision. It reads the destination again before reporting success. No force push, automatic merge, unpublished checkout edits, credentials or private evidence go along for the ride.

- [Maxxing landings](https://github.com/jonmagic/maxxing/tree/maxxing/landings) preserve the audited linear self-improvement history. Each change requires matching trailers, landing events, exact candidate diff, passing gates, independent approval and fresh health. This branch can be ahead of the integrated code or lack newer documentation from `main`. Full-suite results and promotion to the running driver are separate.
- [Maxxing main](https://github.com/jonmagic/maxxing) carries integrated project changes. Other applications use their own cleared development branches. Their operators handle integration after project checks. An unreviewed private target is never mirrored wholesale.
- An active owner, approval hold, missing evidence, private material, unavailable remote or diverged history can defer a push. Each project gets a recorded disposition and next action. Releases, deployments and uploads require their own authority.

The CLI's explicit [sync and intake](../implementations/typescript/README.md#sync-or-draft-a-goal-explicitly) and [review draft](../implementations/typescript/README.md#prepare-a-local-review-draft) are independent tools. A local draft, cached tracking branch or successful push command alone cannot prove the remote still has the expected tip.

## What remains outside the implementation

The [architecture specification](https://thisistheway.to/engine/llms-full.txt) also describes distributed leases, automated discovery experiments, blind judging and fleet-wide upgrade interlocks. The local supervisor performs evidence review and coordination. Its host locks do not coordinate independent machines. See [guide progress](guide-refresh.md) for the proofs and remaining gaps.
