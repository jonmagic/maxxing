# Where delivery stopped

On December 28, 2026 at 23:47 UTC the portfolio worker was online. GitHub advertised `6ecd304` on main and `047bffc` on maxxing/landings. The private target had reached `ee6cf40`, 68 commits beyond the audit ref. Main and the audit line diverged at `8f5f8c2`. Fast-forwarding one to the other would not integrate the two histories.

## Evidence

| Goal or commit | What happened | Owner and trigger |
| --- | --- | --- |
| workspace-yield-privacy, d39421e | Reviewed and landed Dec 19 at 22:22 UTC. Included in the audit history seen at 1c35b08. | The finite engine advanced private main. A separate operator published a reviewed range. |
| workspace-yield-warnings, 1c35b08 | Landed at 22:59 UTC. A later operator observation matched the live audit ref and private tip. | A GitHub audit ran while the periodic operator visits were active. The observation alone does not identify the person who pushed. |
| workspace-yield-warnings-guard, 047bffc | Landed at 23:58 UTC. The audit tracking ref advanced to it at 00:05 UTC on Dec 20. | A subsequent operator check confirmed the public branch. Integrated main still had separate history. |
| e229690, 367f674, 6ecd304 | Dashboard commits reached main at 13:12, 13:43 and 13:50 UTC on Dec 25. | Three explicit checkout pushes recorded in the origin/main reflog. All are ancestors of the observed GitHub main. |
| reject-ambiguous-review-approval, 9ac823c | Landed at 21:12 UTC on Dec 28. The operator had combined the fixture with other uncommitted edits in the checkout. Neither remote branch carried this change. | The worker finished review, checks, health and private ref update. No integration commit followed. |
| telemetry-merge-partial-ledger-events, 3eee5ac | Landed at 22:59 UTC. Neither destination moved. | The worker advanced its planning base and kept searching. |
| attention-merge-hill-gap-hints, f3c4d7d | Landed at 23:25 UTC. A newer private landing followed at 23:40. Neither destination moved. | The next selection verified private history again. There was no publication work item. |

The last recorded periodic operator visit was Dec 24. That schedule was retired. Its GitHub instructions covered quiet visits. The replacement worker reconciled execution claims and verified the private chain, then chose planning or a goal. It never invoked the trusted publication step. The dashboard read the old visit report. The optional target handoff checks the current tip against configured rules and does not publish. An explicit sync verifies a fast-forward. It cannot select outstanding work from divergent histories.

The distinction matters even for a test-only change. The clean destination failed 10 of 16 candidate commands and 12 of 16 health commands before integration. It lacked earlier verified status, steering, sync race, resource and handoff changes. A passing run in a modified checkout could not certify a patch on that destination.

## Reproduction

The offline target integration fixture supplied a conversion and a dependent label change. Both passed the normal sandboxed checks, scripted independent review, health and compare-and-swap. The review draft verified both commits. Three further finite passes returned zero on the same state. The separate bare destination stayed at its original revision with no delivery record. A new feature goal did not fix this.

## What owns recovery now

The portfolio worker reserves the existing MAXXING slot on an ordinary visit, on a changed private tip and after a restart. It also checks when no goal is ready. An enrolled operator runs one finite pass under project admission. A visit that may need an independent integration review uses live admission. Quiet observations stay local. A pass can publish a contiguous audit range and one main integration. It never starts another worker or promotes a driver. A planner, builder or reviewer cannot run the publisher from the private target.

The worker pins the operator package separately from the driver. Under the project lease it checks registry membership, holds, the authorized state fingerprint, private history, receipts and approvals. An operator policy binds the repository, approved integrations, their parent revisions and verification evidence. The publisher reads the remote and rechecks authorization before the push. The credential helper runs only for the trusted Git transport. Protection or a requirement for a pull request stops direct publication for an operator decision.

Each landing has separate rows for main and maxxing/landings. The private ledger retains the goal, contract hash, attempt, candidate and destination. An isolated index compares the old mode and blob of each reviewed file with the destination. Only the reviewed delta can be staged automatically. The worker compares binary diffs, checks declared context and runs the original and current gates, including health on a fresh checkout of the integrated tree. A conflicting preimage or changed behavior needs integration review. The checkout people use is never an input to the commit. Reviewed groups allow prerequisites to be integrated together, bound to their own verified Git revisions.

A durable save precedes the push. After interruption the operator checks ancestry before doing more work. Both Git transports use the same pre-push check of the actual advertised destination and both require a fresh readback. A successful exit alone proves nothing. Transient failures back off, then stop after three failed attempts. A transport outage before selection consumes no individual goal attempts. After three failed reads the operator makes only a periodic read probe until the remote returns.

The machine view checks the report against the private tip, both destinations and recent landing identities. It shows the last observed main and audit revisions and each pending row. Stale or incomplete evidence cannot report a clean queue. Driver deployment remains a separate operator decision.

Run the disposable regression from the repository root on macOS.

```sh
node --no-addons --test implementations/typescript/supervision/delivery.test.ts dashboard/delivery.test.ts
```

The fixture uses scripted providers and local bare repositories. It reopens the journal after private landing and again after publication before recording success. It also exercises the operator pass on both branches with an unavailable remote, failed checks and changed authority.

## Divergent TypeScript integrations

On two successive visits the old operator classified independent edits near opposite ends of the same file as a conflict. The disposable regression in `supervision/divergence.test.ts` reproduces that case. A changed file no longer requires a batch plan when the original goal and its evidence remain eligible.

For divergent regular text files the enrolled operator runs Git's three-way file merge on the destination, private parent and reviewed blob in a disposable bare repository. It never uses the user's checkout. A content conflict, mode change, deletion, add/add collision, unsafe file or ambiguous result stops the integration. Changed declared context also requires review. Earlier exceptions, held goals and explicit base restrictions retain their existing boundaries.

The operator runs the combined checks and fresh health against the integrated tree. The existing independent reviewer receives the goal, reviewed patch, relevant destination changes, proposed delta and verification identity without tools. Unreadable or oversized evidence stops the attempt. An affirmative verdict is bound to the original landing, actual parent, tree, commit, commands and reviewer route. The worker rechecks main around review and again before publication. A changed destination invalidates that approval for the new base. The trusted publisher still needs fresh authorization and remote confirmation. No worker can resolve a real conflict by choosing a side.

## Reviewed recovery batches

For older divergent landings the same worker can process an ordered set of independently reviewed integrations. Each plan pins the original candidates, prerequisite candidates, destination parent, patch, tree, deterministic commit, commands and review evidence. Enrollment requires a verified idle owner. Never copy a private branch wholesale onto main.

On a quiet visit the operator reads main and selects at most one eligible plan. It records the attempt before rebuilding the commit from the approved patch in a disposable bare repository. Both the tree and the commit must match. It runs the combined current and historical checks and fresh health against that tree. A ready receipt only admits the revision to the existing publisher. The operator checks branch controls again and confirms ancestry on a fresh remote read before marking any member published.

Interrupted checks consume an attempt. Transport errors back off, with at most three preparation attempts. A changed destination, rejected review, failed gate or incompatible historical contract stays visible for a new disposition. A later private landing cannot erase a member. The delivery journal and approved plans are separate from the running driver and from the user checkout.

Run the replay fixture with the delivery tests.

```sh
node --no-addons --test implementations/typescript/supervision/*.test.ts dashboard/delivery.test.ts
```

## Investigate a stopped delivery

An enrolled supervisor can give its existing read-only planner one investigation when ordinary planning has reached its empty-pass limit. Standalone queues do not read delivery state. The trusted operator records the first failed source check in the report. A source stop covers the remaining uninspected prefix followers on both branches. A separate destination failure or an explicit policy hold retains its own disposition.

The [projection](../implementations/typescript/supervision/obstruction.ts) validates the tip, both rows for each candidate, freshness and confirmation identities. The [investigation](../implementations/typescript/supervision/investigation.ts) also checks the identities against verified landings. Its input contains check and action codes, destination names, the first candidate, counts and a bounded sample of goal IDs. It excludes the raw failure, matching text, repository contents and operator instructions. A missing or expired observation cannot establish successful delivery.

The host must use the same selection at admission and execution. Keep ready goals, outstanding decisions, holds, path recovery, cooldown, health, project leases and provider limits in force. Persist the selected key and prompt digest in the existing turn before inference. Check the input again before accepting a result. The key covers the obstructing change, destinations, last action and check. Revisits, newer timestamps, additional followers and a restart cannot fund another call. A different first stop can qualify after cooldown. A clean report rests. Never change the mission or clear ordinary pass counts to wake the planner.

The private turn retains the decision, rationale, proposed next action and wake condition. A proposed goal, evidence request, justified wait or protected repair proposal has no execution authority. The trusted delivery operator can inspect the proposal and pursue a separately authorized reviewed change. The dashboard receives only a matching key and fixed disposition category. Interruption after reservation spends the opportunity even when no answer survived. Keep the original turn for inspection.

Run the delivery tests above and the focused replay from the repository root.

```sh
node --no-addons --test implementations/typescript/supervision/investigation.test.ts implementations/typescript/supervision/obstruction.test.ts dashboard/delivery.test.ts
```
