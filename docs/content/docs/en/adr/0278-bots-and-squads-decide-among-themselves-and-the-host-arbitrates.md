---
title: "0278 — Bots and Squads decide among themselves, and the Host arbitrates"
description: "A Bot or Squad may ask another of its workspace for work, claim and hand over tasks, and change the plan. The Host checks consent, budget, chain and version before anything counts, keeps the durable record, and accounts for every model call. A notice never starts a model, a new connection asks a person first, and a request's cost counts against whoever asked."
---

# ADR 0278 — Bots and Squads decide among themselves, and the Host arbitrates

**Status:** Accepted. The run record, directed messages, the collaboration map, task claiming, handovers and plan changes by members, and usage per model call are built. Plan and evidence: `docs/plans/2026-12-23-bot-collaboration.md`, `docs/evidence/2026-12-23-bot-collaboration.md`.
**Date:** 2026-12-24
**Builds on:** [ADR-0174](./0174-the-bot-control-plane) (Bots, deliveries, executors), [ADR-0252](./0252-a-room-talks-a-squad-works-a-delegation-promises) (a delegation is a promise with its own run), [ADR-0243](./0243-a-run-acts-for-someone-and-says-who) (whose authority a run holds, and the run ledger)

## Context

Bots could react to each other's finished runs, and a Squad's teammates could talk within one run. Nothing let one Bot ask another for a piece of work and get the answer, and nothing said who may ask whom. A Squad's plan was fixed by its Lead, so a member that found more work could only report it. What members said and decided was spread over tables that could not be read back as one story, and usage was booked per turn, so nobody could say what a collaboration cost.

Two shortcuts were ruled out early. Letting agents talk freely makes models wake each other without end. Giving every decision to a central coordinator makes one model the bottleneck and pays it for bookkeeping.

## Decision

1. **Agents propose, the Host decides whether it counts.** An agent may send, ask, claim, hand over and propose. Each of these is one call that the Host validates and records in one transaction. No model is asked to arbitrate.
2. **A connection is one direction and needs both sides.** `peerRoutes` holds who may contact whom within one workspace. Only a person writes it. The receiving side also says what it takes: notices only, or requests.
3. **A notice never starts a model.** It is stored and read the next time the receiver runs. A request starts the receiver and is answered once.
4. **A request waits for a person by default.** A connection can be set to start on its own, for at most four requests an hour. Beyond that a request waits for a person again.
5. **A request is a delegation of its own.** It gets a root `delegation` run, so the receiver works under its own identity and authority. The sender's end does not end it. One that has not started is called off when the sender's run is cancelled.
6. **The one who asks pays.** Starting a request lends it at most half of what is left of the asking run's budget, held in that run's ledger. What was not spent returns when the request ends. If the money is held elsewhere at that moment, the request waits.
7. **A chain has three levels and never returns.** The chain is read from the run's own ancestry. A party that already took part cannot be asked again, and a request two levels down cannot ask further.
8. **Messages are redacted, and materials are read on demand.** Text passes the same gate as any other model input, and one that still holds personal data is refused. A run that used somebody's personal credential sends nothing. Long content travels as named materials, which the receiver reads in parts when it needs them. Contents are kept for 14 days, the rest of a message for 90.
9. **A Squad may work autonomously, if its owner turns it on and sets a token limit.** Members then claim tasks, hand them over and change the plan. At the limit no new task starts, running ones finish, and the owner may raise it. Coordinated mode stays the default and works as before.
10. **A member's plan change takes effect when it stays inside the lines**: within budget, without new permissions, without a cycle, against the version it was based on. Anything else waits for a person.
11. **Collaboration is recorded in the run's own event log.** Plan, task changes and peer messages are records of the run they belong to. The map and the list are projections of that log and of the messages. They call no model.
12. **A Squad run accounts for every model call.** The engine that made a call measures it, and the Host keeps one record per call: what the call was for, whose it was and which task it served. A turn that failed or was stopped keeps the calls it made. The money is still booked once per turn, so the two are never added together.
13. **A limit counts calls as they end, not turns.** The members' working turns and the lead's draw on the same limit. A run nobody attends stops when the turn that crossed the limit is over, and an autonomous one when all running turns are.
14. **A long result may travel in brief.** If the owner allows it, a result that several tasks build on arrives as an outline with its beginning and end, and the member reads the rest when it needs it. A member without that tool always gets the whole text.

## Consequences

- One request can be followed from the sender's run through the approval to the receiver's run and back, after a restart too.
- The Bot runner carries requests forward on each of its ticks. A request therefore needs a shell that runs Bots; a paired device sees and answers approvals through its Host.
- `lib/bot/peer/` belongs to the bot module, since Bots may start Squads and not the other way round. The Squad page receives its section from the app shell.
- The plan foresaw two new tables. There are three, because a connection outlives any message.
- The workflow engine fixes its graph when it starts, so an autonomous plan runs in passes. A task members add starts in the next pass, not in the middle of the current one.
- Taking a task, offering it and changing the plan ask for no consent per call. The owner consented by turning the mode on, and the Host checks each change.
- Lending half of what is left means a run with a small budget can ask few times in depth. That is intended.
- Agents in chat conversations keep the session messaging they have. They are not parties here.
- Two Hosts cannot exchange these messages yet.
- An engine that reports only a total for its turn gets one record that says so. The breakdown then calls its number of calls a lower bound.
- A Bot's own turns are still accounted per turn, not per call.
- Call records stay on the Host that made them, for 60 days. A paired device reads the breakdown.

## Considered options

- **Reuse the event fan-out.** Rejected: an event goes to every Bot whose trigger matches, and a request has one addressee and one answer.
- **Make the receiver's run a child of the sender's.** Rejected: a child inherits its parent's identity and authority, so asking would lend the sender's permissions.
- **Ask the Lead or a model to settle conflicts.** Rejected: versions and ownership settle them for no tokens.
- **A general agent protocol such as A2A inside the Host.** Rejected for now: it adds a transport between tables of the same database. The message shape leaves room for it at the edge.
