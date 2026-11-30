# Why Maxxing

Coding agents can write a lot of code quickly. The hard part is trusting what they change. Maxxing exists to show, in working code, how an engine can let agents propose changes while it keeps control of what reaches a branch. People decide what is worth building. The engine does bounded work, proves each change, and leaves enough evidence that someone else can check it.

The [engine guide](https://thisistheway.to/engine/) describes that system. Maxxing turns the guide into runnable reference implementations so engineers can read one in a language they know, run it without an AI account, and start an engine of their own.

## Why several languages

Maxxing is intentionally general. A pattern that only works in one runtime, one provider, or one repository is a coincidence, not a design. Each implementation is built by its predecessor and has to land a verified change to its own source before it hands off to the next. That shows the guide's rules can be expressed in a new language, and that the engine can improve real code, not just a demo.

Generalizing is also a reason to stay disciplined. One implementation leads each new milestone, and the others port only what it has already proven. The [multilingual ambition](../AMBITION.md) tracks the handoffs.

## What each goal protects

| Goal | Why it matters | Proven today | Not yet |
| --- | --- | --- | --- |
| Safe landings | An agent should never be able to move a branch on its own say-so. | C#, Swift, Ruby, and TypeScript run checks in isolation, get a verdict from a separate reviewer, run a fresh health check, and advance the ref only if the original commit is still current. | Go's native queue is in progress. Java and Python are planned. |
| Evidence you can follow | A change is only as trustworthy as the record behind it. | Commits carry trailers, and attempt files keep the diff, command output, and verdict. The [first queue walkthrough](first-queue.md) traces a landing back to its evidence. | Matching trailers alone can be recognized as a landing. History with mixed trust needs authenticated landing records. |
| Recovery | Processes crash and state gets lost. Work that already landed should not be redone or charged again. | Credential-free fixtures kill the queue after the ref advances and wipe local state after a landing. Each of the four runners replays from Git without calling a provider or moving the ref. | C# leaves an abandoned worktree behind after a crash. Ruby leaves existing evidence in place on replay. |
| Bounded work | Small goals with runnable checks are easier to review, retry, and stop. | Contracts name the files a change may touch and the checks it must pass. Commands have timeouts, and provider use draws from a rolling allowance. TypeScript proves a hung grandchild process is cleaned up. | Durable parking for provider outages, and goal state that survives restarts with explicit wake conditions, belong to the continuous-work goal in the [guide refresh](guide-refresh.md). |
| Human attention spent well | A person's time should go to decisions, not babysitting. | TypeScript skips a failed goal so others keep moving, parks repeat failures for an operator, and keeps planner proposals that break the rules for a person to review. Issue intake drafts a contract but never schedules it. | Unattended operation on other projects waits for @jonmagic to approve each runner's review baseline and target. |
| Understandable interfaces | Anyone should be able to approach the engine and see what it did. | Each implementation has a selfcheck you can run without credentials. C#, Swift, Ruby, and TypeScript have a local `status` command, and a read-only [dashboard](../dashboard/README.md) shows TypeScript targets. | Every implementation still needs a first-run path from its README to a runnable queue example. |

## Aspiration and current state

The aim is an engine that keeps making verified progress: it resumes after interruptions, keeps unrelated work moving while one goal waits, and reports status even when a provider is down. Today, most runners work through a finite queue and stop. TypeScript comes closest. Its `run --watch` loop re-reads the queue manifest, plans new goals from an objective, and resumes every ten minutes. Running many repositories at once and supervising them as a fleet remains future work in the [guide refresh](guide-refresh.md).

We would rather state a narrow guarantee and prove it than imply a broad one. If this page and the code disagree, trust the code and the selfchecks, and [open an issue](https://github.com/jonmagic/maxxing/issues/new) so we can fix the page.

The [ethos](ethos.md) describes how we work toward these goals day to day.
