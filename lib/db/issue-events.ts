/**
 * Issue activity trail — Dexie table `issueEvents` (schema v170).
 *
 * Append-only, and shaped exactly like the three event tables that came
 * before it (`chatGoalEvents`, `agentPlanEvents`, `loopEvents`):
 * `{ id, <fk>, kind, ts, payload }` with the index string
 * `"&id, <fk>, [<fk>+ts], kind, ts"`. There is no shared generic `EventLog<T>`
 * in this repo — it is a copied pattern, deliberately, so each domain keeps a
 * discriminated payload the UI can render without runtime checks.
 *
 * Comments live here too (`kind: "commented"`) rather than in a table of their
 * own, so the issue detail panel renders one merged activity+comment timeline.
 * Comments are append-only, matching `AgentTaskComment`.
 *
 * Cascade-delete is the CRUD layer's job (`deleteIssueEvents`), never a Dexie
 * hook — same rule `lib/db/goals.ts` and `lib/db/plans.ts` follow.
 */

import Dexie from "dexie"

import { emitIssueEvent } from "@/lib/issues/event-bus"
import type { IssueEvent, IssueEventPayload } from "@cognia/plugin-contract/types/issues/index"
import {
  captureDatabaseScope,
  DatabaseScopeChangedError,
  getDb,
  type DatabaseScopeSnapshot,
} from "./schema"

/**
 * An entry as it is stored. `relayPending` is written with the entry itself,
 * so an entry whose write committed is relayed to the issue wakeups even when
 * the process dies, or the bridge is taken down, before it gets to it: the
 * next bridge replays what is still marked. Only this device's own appends
 * carry it; a copy sent to another device never does.
 */
type StoredIssueEvent = IssueEvent & { relayPending?: 1 }

function withoutRelayMark(row: StoredIssueEvent): IssueEvent {
  const { relayPending: _relayPending, ...event } = row
  return event
}

export interface AppendIssueEventInput {
  issueId: string
  payload: IssueEventPayload
  /**
   * Unix epoch ms. Normally omit it and let the module assign one — see
   * `nextEventTs`. Passed explicitly only by tests that need fixed values.
   */
  ts?: number
}

/**
 * Last timestamp this process handed out.
 *
 * `Date.now()` has millisecond resolution, which is NOT enough to order an
 * activity trail: creating an issue and labelling it, or any multi-field edit,
 * routinely produces several events inside one millisecond. Equal `ts` values
 * make the `[issueId+ts]` index fall back to primary-key order, and the
 * primary key is a random UUID — so the timeline came back shuffled.
 *
 * Auto-assigned timestamps are therefore forced strictly increasing. The skew
 * is at most a few milliseconds under burst and self-corrects as soon as the
 * wall clock catches up.
 */
let lastAssignedTs = 0

function nextEventTs(explicit?: number): number {
  if (explicit !== undefined) {
    // Honour injected values verbatim (tests depend on it), but let them raise
    // the watermark so a later auto-assigned event still sorts after them.
    if (explicit > lastAssignedTs) lastAssignedTs = explicit
    return explicit
  }
  const ts = Math.max(Date.now(), lastAssignedTs + 1)
  lastAssignedTs = ts
  return ts
}

/** Test-only: reset the monotonic watermark between cases. */
export function __resetIssueEventClockForTesting(): void {
  lastAssignedTs = 0
}

/** Entries waiting for their root transaction to commit. Dropped with it. */
const pendingByTransaction = new WeakMap<object, IssueEvent[]>()

/**
 * Publish appended entries once they are durable.
 *
 * An append inside a caller's transaction (a run settle, a multi-field edit,
 * creating a project with its first issue) is not committed when `add`
 * resolves: the transaction may still abort, and a subscriber reading other
 * tables from inside its zone fails with "not part of transaction". So the
 * entries wait for the ROOT transaction's `complete` (a nested transaction
 * resolving is not a commit) and are published outside any transaction zone.
 * An aborted transaction never fires `complete`, so its entries are never
 * published. Same pattern as `lib/db/messages.ts` and
 * `lib/db/memory-governance.ts`.
 *
 * Account changes invalidate the live feed even if the old transaction commits.
 */
function publishAfterCommit(event: IssueEvent, scope: DatabaseScopeSnapshot): void {
  let transaction = Dexie.currentTransaction
  while (transaction?.parent) transaction = transaction.parent
  if (!transaction) {
    if (scope.isActive()) emitIssueEvent(event)
    return
  }
  scope.assertActive()
  // One queue and one `complete` listener per transaction: Dexie runs a
  // transaction's `complete` listeners newest first, which would publish a
  // multi-append write backwards.
  const queued = pendingByTransaction.get(transaction)
  if (queued) {
    queued.push(event)
    return
  }
  const queue = [event]
  pendingByTransaction.set(transaction, queue)
  transaction.on("complete", () => {
    Dexie.ignoreTransaction(() => {
      for (const entry of queue) {
        if (!scope.isActive()) break
        emitIssueEvent(entry)
      }
    })
  })
}

/**
 * Append one entry. `kind` is derived from the payload rather than passed
 * separately, so the indexed column can never disagree with the payload's
 * discriminator.
 */
export async function appendIssueEvent(input: AppendIssueEventInput): Promise<IssueEvent> {
  const event: IssueEvent = {
    id: crypto.randomUUID(),
    issueId: input.issueId,
    kind: input.payload.kind,
    ts: nextEventTs(input.ts),
    payload: input.payload,
  }
  const stored: StoredIssueEvent = { ...event, relayPending: 1 }
  const owner = Dexie.currentTransaction?.db
  const db = getDb()
  if (owner && owner !== db) throw new DatabaseScopeChangedError(owner.name, db.name)
  const scope = captureDatabaseScope()
  await db.issueEvents.add(stored)
  publishAfterCommit(event, scope)
  return event
}

export interface ListIssueEventsQuery {
  issueId: string
  /** Newest first when true (the detail panel's default). */
  descending?: boolean
  limit?: number
}

export async function listIssueEvents(query: ListIssueEventsQuery): Promise<IssueEvent[]> {
  const db = getDb()
  const collection = db.issueEvents
    .where("[issueId+ts]")
    .between([query.issueId, Number.NEGATIVE_INFINITY], [query.issueId, Number.POSITIVE_INFINITY])

  const rows = await (query.descending ? collection.reverse() : collection).toArray()
  return (query.limit === undefined ? rows : rows.slice(0, query.limit)).map(withoutRelayMark)
}

/**
 * Entries strictly newer than a per-issue time, oldest first within an issue,
 * in one indexed query. Lets a sync ask a whole container "what changed since"
 * without reading any quiet issue's trail.
 */
export async function listIssueEventsSince(
  sinceByIssue: ReadonlyMap<string, number>
): Promise<IssueEvent[]> {
  if (sinceByIssue.size === 0) return []
  const rows = await getDb()
    .issueEvents.where("[issueId+ts]")
    .inAnyRange(
      [...sinceByIssue].map(([issueId, since]) => [
        [issueId, since],
        [issueId, Number.POSITIVE_INFINITY],
      ]),
      { includeLowers: false, includeUppers: true }
    )
    .toArray()
  return rows.map(withoutRelayMark)
}

/** Committed entries no wakeup bridge has handled yet, oldest first. */
export async function listUnrelayedIssueEvents(): Promise<IssueEvent[]> {
  const rows = await getDb().issueEvents.where("relayPending").equals(1).sortBy("ts")
  return rows.map(withoutRelayMark)
}

/** The bridge handled these entries: nothing replays them again. */
export async function markIssueEventsRelayed(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  await getDb()
    .issueEvents.where("id")
    .anyOf([...ids])
    .modify((row: StoredIssueEvent) => {
      delete row.relayPending
    })
}

/** Rows as another device may have them: the relay mark is this one's own. */
export function issueEventsForSync(rows: readonly IssueEvent[]): IssueEvent[] {
  return rows.map(withoutRelayMark)
}

/** Just the comments, oldest first — for the comment composer's thread. */
export async function listIssueComments(issueId: string): Promise<IssueEvent[]> {
  const rows = await listIssueEvents({ issueId })
  return rows.filter((event) => event.kind === "commented")
}

/**
 * Cascade target for `deleteIssue`. Returns the ids it removed.
 *
 * The caller needs them because `issueEvents` is companion-synced and a pull
 * only ever carries rows that still exist, so a trail dropped without a
 * tombstone stays on a paired phone under an issue that is already gone.
 */
export async function deleteIssueEvents(issueId: string): Promise<string[]> {
  const table = getDb().issueEvents
  const ids = (await table.where("issueId").equals(issueId).primaryKeys()) as string[]
  await table.where("issueId").equals(issueId).delete()
  return ids
}

/** Cascade target for deleting a whole issue-project. Returns the ids it removed. */
export async function deleteIssueEventsForIssues(
  issueIds: readonly string[],
  db = getDb()
): Promise<string[]> {
  if (issueIds.length === 0) return []
  const table = db.issueEvents
  const ids = (await table
    .where("issueId")
    .anyOf([...issueIds])
    .primaryKeys()) as string[]
  await table
    .where("issueId")
    .anyOf([...issueIds])
    .delete()
  return ids
}
