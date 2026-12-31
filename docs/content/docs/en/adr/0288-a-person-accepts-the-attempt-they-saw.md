---
title: "0288 — A person accepts the attempt they saw"
description: "Every attempt at a board task has one execution run, and the board, the Issue, the phone and the run panel read it. Only a person accepts, and a verdict belongs to one attempt. Agent work is sent once: it is retried only while nothing was sent, and a failed save repeats the save. A completion event is emitted once per run, for success unless the trigger asks for more, and after the acceptance when one is due."
---

# ADR 0288 — A person accepts the attempt they saw

**Status:** Accepted. Both batches of the plan are built. `docs/plans/2026-12-30-task-attempts-and-acceptance.md` is the plan.
**Date:** 2026-12-30
**Amends:** [ADR-0132](./0132-issue-tracker) (when an Issue is done, what a rework is), [ADR-0220](./0220-agents-console-and-builder) (verdict buttons on the card), [ADR-0264](./0264-a-delivery-plugin-drives-the-stages-and-the-host-keeps-acceptance) (§2, who may complete an Issue with no hold)
**Related:** [ADR-0070](./0070-risk-ceremony-policy-layer) (unknown is not risky), [ADR-0128](./0128-scheduler-host-neutral) (scheduler), [ADR-0167](./0167-the-schedule-belongs-to-the-account) (schedules), [ADR-0247](./0247-long-lived-work-carries-a-mandate-and-follows-its-threads) (no further task record), [ADR-0252](./0252-a-room-talks-a-squad-works-a-delegation-promises) (Squads)

## Context

An assistant can hand out work. A review of the task board, the Issue bridge, the scheduler and Squads found that it cannot yet say reliably whether the work is done, which execution a person approved, or where it ran:

- **An approval names the task, not the attempt.** An old approval sent after a rejection accepts the second result, which nobody has read. The card offers the buttons without showing the result.
- **Several places decide that work ended.** An Issue reports failure and releases its lock while the scheduler still retries. A Squad reports success while tasks that depend on a retried child never ran.
- **A failure after the work repeats the work.** When the workspace cannot be saved, the scheduler sends the same instruction to the agent again.
- **"Completed" events fire early, twice or for the wrong outcome.** One Squad run starts the next task twice, a cancelled run matches a completion trigger, and a Bot task counts as done when it was only queued.
- **An attempt of a plain board task has no execution run.** The panel that shows progress, changes and controls has nothing to open, so stop, steer and evidence exist for some tasks only.

The parts already exist: attempts, execution runs, delivery receipts and completion holds. What is missing is who writes each state, and on what evidence.

## Decision

1. **One attempt has one execution run.** The board, the Issue, the phone and the run panel read that run for progress, evidence and control. No new task record is added. Trying again before anything was sent stays in the same attempt. Work that was sent again is a new attempt.
2. **Each state has one writer.** Everything else reads it or asks its owner.

   | State                                       | Written by                                                                   |
   | ------------------------------------------- | ---------------------------------------------------------------------------- |
   | Progress and end of an execution run        | The engine that runs it                                                      |
   | Attempt settled, and the task's column with it | The executor of that attempt, once, in one transaction                    |
   | Verdict                                     | A person. Only "rework" can also come from the assistant of §13              |
   | Issue run settled                           | The Issue bridge, once the attempt is final. A waiting retry is not final    |
   | Issue done                                  | A verdict or a merge under §6, or a person's own move                        |
   | Completion event                            | The owner of the run                                                         |

3. **A verdict belongs to one attempt.** It is stored on the attempt with the person, the time, the outcome and the reason. The transaction that writes it checks that this attempt is still the one waiting. Otherwise the answer is "expired" and nothing changes. Sending the same verdict twice records one.
   - The result is shown before it can be judged. The card opens it, and dragging the card to the completed column opens it too.
   - A verdict on work that an Issue started is written on the attempt and on the Issue run in the same transaction, so it is given once. Single agent, Squad and GitHub loop follow the same rule.
   - On an Issue the verdict is about the newest run that handed something over. A later run that failed, was cancelled or only checked in leaves that result as it was. The card of an earlier run can still be judged on the board. That settles the card and does not move the Issue.
   - Delivery receipts and completion holds (ADR-0264) stay as they are. The verdict adds the case where a run handed over no pinned version.
4. **A rejection needs a reason and says what follows.** *Rework* starts the next attempt with the reason: a single agent goes on in the same session, a Squad or the GitHub loop starts a new run. For an Issue each rework is a new Issue run that names the one it reworks. *End* closes the task as failed. An accepted task can be reopened for rework in the same way. The earlier acceptance stays on record, and work it already triggered is not recalled.
5. **A person is asked by policy, and passing without a question is not an acceptance.**
   - "Always" asks every time, "never" does not ask.
   - "When there is a risk", the default, asks when files changed, something was sent outside, a check failed or the turn did not finish. Read-only work passes, and the attempt records why nobody was asked. Following ADR-0070, a fact that was not reported is not a risk. Only an attempt with no run record is asked about for lack of evidence.
   - A check counts as it went the last time it ran. Files that a build or a test run generated, and what a person edited meanwhile, do not count as changed.
   - The task of an Issue asks under this default even without a risk, because an Issue is done only when a person accepts its result (§6).
   - An attempt under a delivery follows that delivery's acceptance and never asks by itself.
   - What waits for a verdict, and what is blocked and needs a person, appears in "Needs me".
6. **An accepted Issue is done when nothing is left to do.** Without a pull request it is done on acceptance. With an open one it shows "accepted, waiting for merge" and is done when the pull request is merged. It stays open while another run or a sub-issue is open. An agent, a plugin or a workflow cannot move an Issue to done while its latest result waits for a person. A person can.
7. **Agent work is sent once.** A scheduled task that makes an agent work is retried automatically only while the instruction was not sent. The intention to send is stored first, so a crash in between counts as sent. When saving the result or settling the workspace fails, only that step is repeated. This holds for every kind of scheduled agent work. Backup and synchronisation keep their retries.
8. **Pause and stop act on the task's own turn.** Pause stops the turn that is running, and continue starts a new attempt in the same session. Cancelling a task that has sent nothing never interrupts a session somebody else is using. Work that was finished before the stop reached it keeps its result, and the person is told so.
9. **A completion event is emitted once per run, by the run's owner.** It carries the outcome and the run id. A trigger matches success unless it is set to failure or cancellation as well. Work that waits for a verdict emits after the verdict, and a rejection that ends the task counts as failure. The same gate holds for dependent tasks and workflow triggers. A Bot task emits when its delivery settles. The event carries what caused it, so a schedule cannot start itself through its own result.
10. **A Squad is complete when every task is settled.** After a single child is retried with success, the tasks that depend on it continue. Children that wait for a decision keep the Squad open.
11. **A finished dependency unblocks, a person starts.** When a dependency is cancelled, the board offers to remove it or to cancel the task that waits. Priority orders the waiting queue, equal priority is first come first served, and waiting raises the priority so that nothing starves.
12. **The place is shown before the start and is kept.** A line beside Start names the device, the workspace and the model, and which setting decided. A chosen device is used, or the start waits and says so. Neither a start nor a retry moves to another device by itself. New board tasks use the current workspace unless the person picks another or none.
13. **An assistant acts on what it dispatched.** It sees every task of its workspace. It may stop, steer, retry or rework the ones it started, and asks for the others. After two reworks in a row without the person it stops and asks. It never accepts.
   - The conversation it dispatched the work in owns the task. Another conversation of the same assistant asks first, and so does a plugin that calls a tool in the name of one.
   - A rework it asked for is recorded under its own name, with a note when a person confirmed it. A rework that a person asked for or confirmed starts the count again.
   - A confirmation is for the attempt the person was shown, and it does not carry over to a later one.
   - The first start of a task stays with a person or with the Issue run that created it (§11). Work under a delivery is judged with that delivery (§5).
14. **A message says where it goes.** One input offers a note, a message to the running agent with its delivery shown, or an instruction for the next attempt.
15. **A phone asks the computer.** Start, stop, verdict and comment are sent to the Host that owns the task, and the phone shows the change after the Host made it.
16. **A schedule can look before it runs.** Two conditions are offered: the workspace has new commits, or matching Issues exist. An unmet condition skips the run and says why. "Could not tell" is a different answer from "nothing changed".
17. **A plugin gets the run, not only the team.** `runTeam` answers with the run id and the run can be read by it. A refused start changes nothing about an existing team. A team started from a plugin tool belongs to the run that called the tool.

## Considered options

- **Guard the approval with the task's revision.** A comment also changes the revision, so valid approvals would be refused, and the record still would not say which result was accepted.
- **A separate verdict table.** It would be another total state beside attempts, Issue runs and receipts, and all four would have to agree.
- **Let the newest result decide.** Some orchestrators treat a later success as covering an earlier failure. Two independent tasks can then hide each other. Only an explicit retry or rework replaces a result.
- **Let the assistant accept low-risk work.** The one who ordered the work would confirm it. Passing by policy covers the harmless cases and does not call itself an acceptance.
- **Resend the whole turn and make it idempotent.** A model's tool calls cannot be made repeatable in general.
- **Start dependent tasks automatically.** This would extend unattended work before stopping and recovery are reliable.

## Consequences

- A task that failed after its instruction was sent waits for a person instead of being retried.
- Triggers that listen for completion no longer fire on failure or cancellation until they are set to.
- An Issue can stay open after it was accepted, until its pull request is merged. When the state of the pull request cannot be read, a person moves the Issue.
- Automation that moved an Issue to done straight after a run is refused with `acceptance-required`.
- A failed board task that an Issue started is run again from the Issue, so the Issue always has the run that worked on it.
- Old attempts have no verdict and no run. They are shown as they were and are not converted.
