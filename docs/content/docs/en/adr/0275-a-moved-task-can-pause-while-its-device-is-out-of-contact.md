---
title: "0275 — A moved task can pause while its device is out of contact"
description: "Amends ADR-0224. A scheduled task moved to an always-on Host keeps running there when the device it came from disappears, so taking it back while the Host is unreachable can run it twice. A person can now choose, per task, that the Host's copy stops starting runs after a set time without contact. The device then knows when the Host has certainly stopped and says so before a take-back. Off by default."
---

# ADR 0275 — A moved task can pause while its device is out of contact

**Status:** Accepted (Implemented 2026-12-23)
**Date:** 2026-12-22
**Amends:** [ADR-0224](./0224-an-always-on-host-is-a-peer-the-user-brings) (phase A, one owner per item)

## Context

ADR-0224 lets a person take an item back while its Host cannot be reached. The Host's copy cannot be told to stop, so for a while the item may run in both places. For a task that only reads this is harmless. For one that sends a message or writes to another system it is not, and the dialog could only warn.

Work that carries on while the device is away is the purpose of an always-on Host, so stopping by default would defeat it. The user decided on 2026-12-22: a choice per task, off by default.

## Decision

1. **The Host's copy holds a contact lease.** `ScheduledTask.contactLease` is a window and the Host's own time of the last renewal. Once the window has passed, the scheduler skips every start with the reason `contact-lost`; the row stays active and starts again after the next renewal. A person who presses Run now on the Host still gets a run. Windows offered: 1, 6, 24 and 72 hours.
2. **Only an explicit renewal extends it.** `scheduled_task_contact_lease` names the migration that brought the task, and the Host refuses any other. Ordinary traffic from the device does not count: a device that has taken the task back still talks to the Host.
3. **The device records a renewal before it sends it.** The placeholder's owner carries `contactGuard`: the window, the time of the last send, and whether the Host has confirmed. The send time is written in one transaction with the check that the move still stands, and only after the Host has just answered a read. A renewal whose answer was lost therefore still counts, none leaves after a take-back, and an unreachable Host does not push its own stopping time ahead.
4. **The promise is the send time, plus the window, plus two minutes.** The two minutes cover a renewal still on its way. After that a take-back does not run the task twice, and the dialog says so. Before that it names the time. With no confirmed lease it warns as before.
5. **Turning it off or changing the window never promises too much.** Until the Host confirms, a longer window counts as held, and a cleared one promises nothing.
6. The desktop renews every five minutes, also while its window is hidden.
7. **The send time is also the order.** (Added 2026-12-27.) Each request carries it. The Host answers one that arrives after a newer one as held and changes nothing, and the device applies only the answer to its newest request. A renewal already on its way when the person changes the window can therefore not put the old window back on either side. The device runs one request per task at a time, across its windows, and stamps past the Host's last stamp, so a clock that was set back does not make it unheard. An older Host ignores the stamp; the ordering on the device still holds there.

## Consequences

- A device that is switched off or offline is out of contact. A guarded task pauses then, and the control says so.
- A run that had started before the lease ran out finishes. The promise is about starts.
- A one-time task that comes due while paused is skipped, not deferred.
- It covers scheduled tasks. Bots and connections, and the schedules that belong to a connection, keep running, and taking those back can still overlap.
- The two machines' clocks need not agree, because each side measures an interval on its own. A clock set back on the Host reads as lapsed.
- An older Host does not know the command. The setting is then withdrawn and the person is told to update the Host.

## Considered options

- **Pause everything by default.** Rejected by the user: the point of moving work is that it runs without the device.
- **Decide on the device alone.** Impossible: an unreachable Host cannot be told.
- **Phase B's failover leases.** Those move ownership between Hosts. This is smaller: it only stops.
