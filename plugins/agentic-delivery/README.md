# Agentic Delivery

Delivers a local issue end to end on the desktop (ADR-0264, slice one):

1. **Readiness**: the issue is described, out of triage and assigned to an agent (AgentTask) or a team (Squad), its Workspace has a folder, and its project is not paused. Anything a person must fix is asked as a clarification.
2. **Plan**: the assignee drafts a plan (text only; the worktree stays clean) and a person approves it, sends it back with notes, or rejects it.
3. **Dispatch**: the issue is held for acceptance and the delivery's worktree is created on its own branch.
4. **Execute**: the engine runs as a child of the delivery's root, in that worktree. A run that ended on its turn or budget cap, or with an error, is never treated as delivered: a person decides whether to try again.
5. **Verify**: the worktree is captured as a changeset, reviewed and checked at its head. Failures go back to the engine with the findings, up to the configured number of attempts, then to a person.
6. **Pull request**: the verified head is published; the pull request's head always equals the checked head.
7. **Acceptance**: a person accepts the pull request (or sends it back). With the `merged` profile, a person also merges it.
8. **Completion**: the acceptance satisfies the issue's completion hold, the issue moves to Done, and the receipt closes the root's obligation. Each step is the Host's confirmed answer: a refused acceptance is asked again, an issue that does not move is asked of a person, and a stop during completion ends the delivery as stopped. An acceptance counts only for the head it named; when the change moves on, it is asked again at the new head. When a person comments on the issue or the pull request afterwards, the Host voids the acceptance at the same head and asks them again; asking for changes there sends the delivery back to execution.

Every decision is asked on the delivery's root and answered by a person: from the Deliveries view or the issue's panel (the Answer button opens the Host's own dialog), or from the run in the Runs view. The answer is approve, request changes (saying what to change) or reject. An unanswered decision becomes overdue; it is never answered for anyone. Pausing or stopping the root in the Runs view pauses or stops the delivery.

## Where it shows

- **Deliveries** (rail view): every delivery, the ones waiting on you first; each one's stage, plan, timeline, the decision it waits on and, with the `merged` profile, the button to merge the accepted pull request.
- **Issue cards and rows**: a badge with the delivery's stage while it runs, or when it failed.
- **Issue detail**: the delivery's stage, what it waits on and the decision to answer.

## Triggers

- **Start a delivery** (manual): name the issue; optionally the completion profile.
- **Advance a delivery** (manual): queued by the Bot when something a delivery waits on changed; press it to retry a delivery by hand.
- **Decision answered** (event): resumes a delivery whose answer arrived while nothing was waiting.
- **Watch deliveries** (poll): wakes deliveries whose engine run finished, whose root or project was resumed, or whose pull request was merged.

## Settings

`profile` (`pr-reviewed` or `merged`), `baseRef`, `branchPrefix`, `maxAttempts`, `requiredChecks`, `decisionDueHours`, `watchIntervalMs`.

## Build

```bash
node plugins/agentic-delivery/build.mjs --pack
```

`plugin.json` is regenerated from `src/index.ts`; edit the Bot definition there and the translations in `plugin.json`.
