---
title: "0291 — Collaboration servers tell each other what they announced"
description: "Several collab-servers may share one PostgreSQL database. Each one passes what it announced to the others over LISTEN/NOTIFY, and the tickets that open a stream are rows any of them can redeem once. When a message between servers may have been missed, the affected streams end and their clients catch up from the database."
---

# ADR 0291 — Collaboration servers tell each other what they announced

**Status:** Accepted, implemented.
**Date:** 2027-01-01
**Amends:** [ADR-0206](./0206-a-workspace-streams-its-changes-instead-of-being-polled) ("Not decided", more than one server instance)
**Related:** [ADR-0149](./0149-a-person-is-not-a-device) (the collaboration plane), [ADR-0207](./0207-a-collaboration-event-reaches-people-who-are-not-in-the-room) (notifications on the feed), [ADR-0262](./0262-team-files-are-a-files-location-the-collaboration-server-stores) (object storage)

## Context

Every write goes to PostgreSQL, so several servers on one database already agree on the data. Two things lived in the memory of one process:

- **Tickets.** A client trades an authenticated request for a single-use ticket and opens its WebSocket with the next request. Behind a load balancer that request often reached a server that had never seen the ticket.
- **Announcements.** The workspace feed, shared chat and Canvas were broadcast inside one process. A reader connected to another server heard nothing, and had stopped polling because its feed was up.

So a deployment could not add a server for capacity, and could not replace one without a gap in service.

## Decision

1. **A ticket is a row.** `stream_tickets` holds what a ticket opens and for whom, under the organization's row policy. Only a digest of its value is stored. Redeeming it is one `DELETE … RETURNING`, so of any number of attempts on any number of servers one succeeds. The table is unlogged: a ticket lives for seconds, and losing one costs the client one request. The limit of pending tickets now counts per organization, so one organization cannot use up another's.
2. **Servers pass on what they announce with `LISTEN`/`NOTIFY`.** Each server keeps one connection of its own for it. What a server announces goes to its own sockets at once and to the other servers after that. No new component is needed.
3. **Nothing durable travels this way.** A message says what was already committed. Whoever misses one finds it in the database.
4. **A possible gap ends the stream.** Clients already know how to recover from falling behind: they reconnect and catch up. The servers use the same path. When messages may have been missed, a server ends the streams concerned instead of guessing:
   - a server that starts to listen says so, and each of the others answers that it was not heard before;
   - a server that could not pass something on says so once it can;
   - a server that hears again after losing its connection ends its own streams, because the one that spoke meanwhile may be gone;
   - a server that stops sends what it still has and then says goodbye. One that is silent for 35 seconds did not, so the others forget it and end their streams. Both sides introduce themselves again when it returns.

   A server that joins does not disturb the readers of those already running.
5. **The people in a Canvas document are listed across servers.** Each server tells the others who joined and left on its sockets. When a server leaves or falls silent, its people leave the document. Somebody who reconnects to another server stays in the list while the old socket is still closing.
6. **A message may be larger than a notification.** PostgreSQL allows 8,000 bytes, so a longer one is sent in parts inside one transaction, which arrive together and in order. Above one megabyte only the fact that the conversation or document changed is sent. A cursor or a typing update of that size is dropped.
7. **One server on its own pays nothing.** It sends nothing but a sign of life every ten seconds until it meets another.

## What a deployment with several servers needs

- The same `COLLAB_GRANT_KEY` and settings on every server.
- A `COLLAB_DATABASE_URL` that reaches PostgreSQL itself or a pooler in session mode. `LISTEN` does not work through a pooler in transaction mode. The server notices, logs it and tries again every five minutes. It changes no setting of the session, so such a pooler passes nothing on to ordinary writes.
- A database that only this service uses. PostgreSQL delivers a notification to every role that listens in the database, whatever the row policies say.
- Object storage all servers reach: S3, or one directory mounted on each of them.

The load balancer needs no sticky sessions.

## Consequences

- Servers can be added for capacity and replaced one by one. Stop them with SIGTERM, as Docker, Kubernetes and systemd do: a server that is killed cannot say goodbye, and the readers of the others reconnect once. During a rolling update a message an older server does not understand ends its streams at most once every ten seconds.
- Losing the connection to the database ends the open streams when it returns, and their clients reconnect together. A single server is not affected.
- A ticket costs a few statements where it used to cost none. It is asked for once per connection or attachment.
- The shared-chat counters of `/internal/shared-chat-metrics` are those of the server that answers. Collect them from each one.
- Code: `crates/cognia-collab-server/src/peers.rs`, `stream_tickets.rs`, `socket_hub.rs`, migration `0044_stream_tickets.sql`. `peers.rs` has the test with two servers on one PostgreSQL.

## Rejected

- **Redis or a message broker.** It would be one more service to run and secure for messages PostgreSQL can carry.
- **Sticky sessions.** They fix tickets and leave readers on different servers without each other's changes.
- **A table of outgoing messages.** It needs its own cleanup and its own row policies for data that is already in the database.

## Not decided

- **Telling a waiting file host at once.** A Host that waits for a file request asks the database every second, so a request made through another server is picked up within that second. It can join the same channel when a second matters.
