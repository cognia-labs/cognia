---
title: "0289 — A record goes only after what it names is gone"
description: "A process stays in the books until its exit is confirmed, a stored file until it is deleted, a result until it is delivered. A cleanup deletes only what it recognises and what the person saw. Detached background jobs end after 24 hours unless the user extends them, quitting takes at most 15 seconds, and logs, installs and new jobs stop before the disk is full."
---

# ADR 0289 — A record goes only after what it names is gone

**Status:** Accepted. `docs/plans/2026-12-31-resident-process-and-cleanup-safety.md` is the plan. Decisions 1 to 8, 11 and 12 are built. Decision 9 and the usage of a whole process tree in decision 10 belong to its third batch.
**Date:** 2026-12-31
**Amends:** [ADR-0249](./0249-a-background-jobs-completion-reaches-the-agent) (how long a missed result is still delivered), [ADR-0277](./0277-the-host-runs-long-lived-processes-for-plugins) (a start that cannot be saved)
**Related:** [ADR-0244](./0244-a-remote-run-has-stopped-only-when-its-worker-says-so) (stop proof), [ADR-0135](./0135-diagnostic-service-completion) (diagnostic service)

## Context

The Host keeps processes, logs, backups, installs and uploads for a long time. A review of all of them found 64 problems. The normal paths work. The failures share four causes:

- **The record goes first.** A failed stop, delete or save is logged, and the entry that could repeat it is already removed. The process or the file stays, and nobody can find it again.
- **A cleanup guesses.** "Clean up old versions" deleted every directory it did not know, which included the user's profiles. A policy that cannot be read counts as the default policy, and a preview does not bind what is deleted later.
- **A limit is written down but not enforced.** Detached jobs have a 24-hour limit that no code reads. The log budget counts printed bytes instead of bytes on disk.
- **One stuck part stops the rest.** Quitting stops eleven kinds of child processes one after the other. The fourth can wait without a limit.

## Decision

1. **A record outlives what it names.** A process leaves its registry after its exit is confirmed. A row with the key of a stored object goes after the object is deleted. A job goes after its result is delivered. If a stop cannot be confirmed, "stop unconfirmed" is a state of its own: it is visible, it still counts against the limits, and the stop can be repeated. A workspace with such a process is not deleted, and there is no way to force it.
2. **A cleanup deletes what it recognises and what the person saw.** It lists only names the app itself gives out. It works on one account from the first read to the last write. If the policy cannot be read, nothing is deleted. A conversation that changed after the preview is skipped and named in the result.
3. **Every background job has one end.**

   | Job                           | Ends                                                                                                             |
   | ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
   | Started in a conversation     | When the conversation closes. If that request is lost, the Host ends it after 30 seconds                         |
   | Detached from a conversation  | After 24 hours. One hour before, the user is reminded and can extend it by 24 hours. The agent cannot            |
   | Of a delegated child run      | With the child, by the stop proof of ADR-0244. Nothing changes here                                              |
   | Persistent process of a plugin | As in ADR-0277, without a time limit                                                                            |

4. **A restart of the agent process does not end background jobs.** They keep running and return to their conversation, which can read and stop them again. Without a conversation that takes them back, they end 24 hours after they started, but not without the reminder one hour before. Jobs of a delegated child run never return.
5. **After an unexpected error the agent process restarts, but not at once.** Node gives no guarantee for a process that continues after an uncaught exception. Running turns get up to two more minutes, new turns wait for the next process, then it restarts. A child turn that a running turn waits for still runs in the old process. A turn that is cut is marked as interrupted and never repeated on its own. An unhandled promise rejection keeps the existing budget.
6. **Quitting takes at most 15 seconds.** All kinds of child processes stop at the same time, each asked first and forced later. No process starts any more once the quit has begun. What still runs after its owner was asked is ended by its process id, and what is not confirmed even then is written to `unconfirmed-processes.json`, checked at the next start and shown in the Job Center. A process is recognised by its id and its start time, so another one that got the same id is left alone. The cleanup never holds the main thread, because WebKit makes other threads wait for it, and then no time limit passes any more. So macOS gets the answer "later" when it wants to end the app through the Dock or at a logout, and a restart cleans up before it asks for one.
7. **Saving is part of starting.** If a process cannot be saved, its start fails and it is stopped. If a later save fails, the process goes on, the save is repeated and the user is told.
8. **A log is bounded while it is written.** If it cannot be written or rotated, the job goes on. New output is dropped and the log says how much. A buffer for failed writes has a limit, and a closed file is never written to again. One writer serves the desktop app and the resident Host.
9. **The disk is guarded before it is full.** Below 5 GB free the user is warned. Below 2 GB new background jobs, installs and backups are refused and debug logs stop, until 3 GB are free again. A volume smaller than 40 GB uses 10 % and 5 % instead. The volume that would be written counts. Chatting, saving and stopping always work.
10. **Memory and CPU are shown, not enforced.** The process list shows the use of each process tree. Nothing is stopped automatically.
11. **A result is delivered however late it is.** A result up to 6 hours old wakes the agent as before. An older one waits for the user's next message in that conversation. Ended jobs are kept for 30 days and at most 2,000 rows. A row whose result is not delivered or whose stop is not confirmed is never removed.
12. **An unfinished diagnostic upload is deleted 24 hours after its last part.** The deletion is scheduled when the first part is stored, so that no later failure can lose it.

## Considered options

- **Delete in the background and scan for leftovers.** A scan needs a list of what should exist, and that is the record that was removed too early. It stays as a second line for files that have no record at all, such as logs of a job that never started.
- **Force a deletion after a second question.** The process could go on writing into a directory that no longer exists. A process that cannot be stopped ends with the next restart of the computer.
- **End jobs with the agent process.** One error in one conversation would end the builds and tests of all the others.
- **Exit at once after an uncaught exception.** This is the advice of Node.js, but one process serves all conversations, so all running turns would be lost.
- **Limits on memory and CPU.** Linux and Windows can enforce them for a process tree. macOS can only measure and kill, and a large build looks like a fault there.
- **A percentage as the disk limit.** On a disk of 460 GB, 5 % is 23 GB. The app would refuse work while there is room for it.

## Consequences

- A detached job that nobody extends ends after 24 hours. It used to run until the app quit, or forever on a server.
- A plugin process does not start while its database cannot be written.
- After a night offline, old results no longer vanish. They also do not start a turn on their own.
- Existing backup tasks keep all their files until the user sets a number. New ones keep five.
- An entry that says "stop unconfirmed" can stay in the Job Center until the computer restarts.
- Windows cannot confirm the end of a whole process tree (ADR-0244), so the unconfirmed state is more common there.
