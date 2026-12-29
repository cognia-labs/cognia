---
title: "0283 — An agent learns from its work through one reviewed path"
description: "Run retrospectives become the only way an agent turns finished work into skills and project facts. Free rules decide when to look, a person approves every result, and later runs show whether it helped. Memory is repaired first, stays in this repository behind a boundary, and gains effective dates and a decision digest. What changes a prompt stays off until an evaluation shows that it helps."
---

# ADR 0283 — An agent learns from its work through one reviewed path

**Status:** Proposed. The decisions were settled with the owner on 2026-12-29. The text awaits review and nothing is built. The plan is `docs/plans/2026-12-29-agent-learning-and-memory.md`.
**Date:** 2026-12-29
**Amends, once accepted:** [ADR-0202](./0202-memory-ages-and-every-change-can-be-undone) §2 (a project decision also carries the dates on which it applies)
**Related:** [ADR-0103](./0103-cross-host-session-handoff) (handoff), [ADR-0115](./0115-unified-memory-rag-infrastructure) (memory and retrieval), [ADR-0237](./0237-an-agents-harness-evolves-through-probed-approved-versions) (Harness Evolution), [ADR-0268](./0268-daily-coding-drives-official-harnesses-through-one-converged-loop) (Claude Code and Codex first), [ADR-0280](./0280-the-terminal-ui-becomes-a-client-before-it-leaves-the-repository) and [ADR-0282](./0282-the-code-index-becomes-a-library-others-can-embed) (when code leaves this repository)

## Context

A study of nine open source memory projects proposed moving `packages/memory` to its own repository and adding six abilities: incremental learning, learning from experience, effective dates, layered loading, a digest that refreshes, and handoff between agents. The facts below were checked on `dev` at `cd49b8141f`.

**Four learning paths exist and none closes the loop.**

| Path                                                       | What it lacks                                                                                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run retrospective (`lib/execution/run-retrospective.ts`)   | It has evidence, a before and after, and approval. It starts only from a button, sees event titles but not the conversation, and always creates a new disabled skill |
| Skill suggestion card (`lib/skills/session-suggestion.ts`) | It appears only for a session without a single error, so "failed, then fixed" is never learned                                                                      |
| Agent findings (`lib/memory/agent-findings.ts`)            | Its only caller is "save this message as a memory". An accepted draft is queued, but nothing in the app processes the queue                                         |
| Experience library of Harness Evolution (`lib/harness/`)   | It is off by default, runs on the desktop, repeats tasks to test a change, and feeds only its own editors                                                           |

**Learning misses most of the work.** Memory extraction after a turn runs only for the session on screen. Turns of Codex and other external agents never start it. Each new turn queues the whole conversation again from its first message.

**Nothing shows whether a skill helped.** `usageCount` counts how often a skill was put into a prompt. Updating a library skill overwrites it, and no earlier version is kept.

**Memory itself has open defects.** A review on 2026-12-27 listed 61 items, 13 of them serious. Ten of the 13 were confirmed in the code while this ADR was written. For example, a background merge can overwrite a correction the person has just made, because it does not compare versions.

**The memory package does not separate today.** 22 commits changed `packages/memory/src` in 120 days, and 21 of them also changed other code, not counting docs, translations and changesets. Without three bulk commits it is 18 of 19. Its dependency `@cognia/redact` is used by 359 source files across the repository, most of them outside memory.

## Decision

### Learning from work

1. **Run retrospectives are the only path from finished work to a skill or a project fact.** The suggestion card and agent findings become inputs of that path, and their separate code is deleted. Harness Evolution stays apart as an expensive optimisation that a person starts on purpose.
2. **The unit is a stretch of work, and free rules decide whether to look at it.** A stretch ends when the session goes idle. A model is called only after a signal: a command or test that failed and then passed, a correction by the person, the same failure in another stretch, or the same procedure succeeding repeatedly. Automatic analysis runs at most 20 times a day by default. The rest waits for the next day. Starting it by hand is not limited.
3. **It reads the conversation under the permission that memory already uses.** Temporary sessions and sessions that forbid learning are not read. Text is redacted before it leaves, and is not sent when redaction fails. Content from outside is evidence, never an instruction.
4. **One failure is not a rule.** A failure is proposed only when it happens a second time or the person corrected it. A fact about the environment goes to project memory. Steps go to a skill, with the conditions under which they apply.
5. **A person approves everything.** The proposal appears as a card in the conversation it came from, with a diff that can be edited. Proposals left open appear in the existing `/inbox/needs-me` list. A paired phone can approve, edit and dismiss them too, and the Host carries out the result. Nothing takes effect before approval.
6. **A practice of one project goes to its repository, a general one to the skill library.** Repository skills are files that Claude Code and Codex load themselves. Cognia writes them to the working tree and never commits them. Library skills keep their earlier versions and can be restored. Both refuse an approval when the target changed after the proposal.
7. **Use is recorded in separate steps.** For a learned skill these are: offered, called, the check that followed, and a correction by the person. A skill that is never used or often followed by failure leads to a proposal to change or retire it. The numbers show a correlation, not a cause.
8. **Every message is learned from once, whichever engine wrote it.** Progress is stored per session and per kind of learning. It moves only after the result is saved or the answer was clearly "nothing to learn". Background sessions and external agents are included.

### Memory and handoff

9. **`packages/memory` gets a boundary, not a repository.** The provider adapter moves to the host, the evaluator gets its own entry, caches belong to an instance, and 34 deep import paths become about five entries. A check lets outside dependencies only fall. The conditions for discussing a repository are those of ADR-0280. ADR-0282 decides differently for the code index because other products are meant to embed it.
10. **A project decision can say when it applies.** `effectiveFrom` and `effectiveUntil` hold dates that the conversation states or the person enters. A model does not guess them. A decision that is not yet in effect is not presented as current. `validFrom` and `validTo` keep their meaning: when Cognia held a text.
11. **Three layers are built from what exists.** The first is the short memory, the second a digest of the project's current and rejected decisions, the third the full text and its evidence, read with the retrieval tools. No summary is generated per memory.
12. **The digest is derived and never evidence.** Every entry names its sources. A changed source makes the digest stale, and it is rebuilt once when the project is idle. While it is stale, the original facts are used. An entry disappears at once when its source is deleted or the reader may not see it.
13. **A handoff is generated from records at the moment it happens.** It lists unfinished steps, failed attempts, what was verified and what was not, and the next step. It takes them from tasks, commands and tests, not from notes the agent has to maintain.

### Proof

14. **What changes a prompt stays off until it proves useful.** This covers learning from work and the digest. Pairs of real tasks show whether the lesson of the first helps in the second, and counterexamples show whether it is applied where it does not belong. The default changes only when all four hold:
    - repeated mistakes fall by at least half;
    - no fewer tasks succeed than with today's memory;
    - no lesson is misapplied in a counterexample;
    - tokens rise by at most 10%.
15. **Repairs come first.** The serious defects and those on the learning path are fixed before anything is added, and the baseline is measured after that.

## Consequences

- One place shows what an agent learned, from what, and whether it helped. The person has to review proposals, and unreviewed ones have no effect.
- A repository skill also works in Claude Code and Codex without Cognia. It can be published with the repository, so the card says which file it writes.
- Learning from work gets its own switch. Learning from chats is off by default today, and passing the evaluation does not change that. After it passes, learning from work is on for people who already allow learning from chats. Anyone else is asked once, at the first signal.
- More sessions are covered, but each message is processed once. Whether the number of model calls rises or falls has to be measured.
- One evaluation needs about 80 real agent runs. That can show a large difference, not a small one.
- No skill call event was found in the Codex client. Until that is settled, a use there counts as unknown, not as unused.
- Approval on the phone extends the protocol between paired devices. The phone cannot approve while the Host is out of reach.
- New tables hold learning progress, signals, skill versions, skill use and the digest. They are additions, and existing data is not rewritten.
- Identity, permissions, storage, synchronisation and model access stay in the host. The package boundary does not fix defects there.

## Alternatives considered

- **Create the `cognia-memory` repository now.** The study reports a working isolated build. Rejected because nearly every change would need two repositories, and the redaction rules would have to be copied or published.
- **Put skill learning into the memory package.** Rejected: it would be a fifth path, and the glossary already says that a procedure belongs to a skill, not to memory.
- **Use the Harness Evolution library for daily work.** Rejected: a lesson there needs a new test run before it applies, which costs too much for everyday tasks.
- **Apply low-risk lessons automatically.** Rejected for now: a wrong lesson would act before anyone sees it.
- **Compress long sessions into observations, as Mastra does.** Rejected: the engines already compact their own context, and a second mechanism would compete with them.
- **Store three layers for every memory, as OpenViking does.** Rejected: most memories are one or two sentences, so the layers would repeat each other.
- **Adopt a graph database for effective dates.** Rejected: two dates on a project decision do not need one.
