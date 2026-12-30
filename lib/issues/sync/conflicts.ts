/**
 * Sync conflicts as events (spec 2026-09-06, D2), and the remote changes the
 * board could not take.
 *
 * A conflict is a `sync_conflict` event. It is open until a
 * `sync_conflict_resolved` event names it. Both live on the trail, so the
 * conflicts panel needs no table and the phone sees them through the sync
 * it already has. Resolving with the losing side re-applies that value
 * through the normal writers, attributed to the person, so the next
 * reconciliation pushes it (a human decision beats the remote's timestamp).
 * A write the board refuses leaves the conflict open.
 *
 * Both sides are recorded in a form that can be put back: an assignee as the
 * actor it was, a cycle as the row it was (with its remote id). A label alone
 * would turn an agent into a stranger and an unknown milestone into none.
 */

import { getDb } from "@/lib/db/schema"
import { acceptanceScopeTables } from "@/lib/db/issue-acceptance-scope"
import { appendIssueEvent } from "@/lib/db/issue-events"
import { moveIssue, setIssueAssignee, setIssueCycle, touchIssueExternalRef } from "@/lib/db/issues"
import type {
  Issue,
  IssueActor,
  IssueCycle,
  IssueEvent,
  IssueExternalRef,
  IssueStatus,
  IssueSyncField,
} from "@cognia/plugin-contract/types/issues/index"
import { externalKeyOf } from "@cognia/plugin-contract/types/issues/index"
import type { LabelRow } from "@/types/labels"
import {
  applyRemoteField,
  fieldValuesDiffer,
  localFieldValue,
  remoteAssigneeActor,
  type RemoteFieldRefusal,
  type RemoteFieldValue,
} from "./apply"
import { pendingInboundOf, withPendingInbound } from "./ref-meta"

/** A cycle in a recorded conflict: the local row, the remote identity, or both. */
export interface RecordedCycle {
  cycleId?: string
  externalId?: string
  name?: string
}

/** One side of a conflict, in the form it can be written back from. */
export type RecordedValue = RemoteFieldValue | IssueActor | RecordedCycle

export interface OpenSyncConflict {
  eventId: string
  issueId: string
  ts: number
  provider: string
  field: IssueSyncField
  winner: "local" | "remote"
  localValue: unknown
  remoteValue: unknown
}

function toOpenConflict(event: IssueEvent): OpenSyncConflict | null {
  if (event.payload.kind !== "sync_conflict") return null
  return {
    eventId: event.id,
    issueId: event.issueId,
    ts: event.ts,
    provider: event.payload.provider,
    field: event.payload.field,
    winner: event.payload.winner,
    localValue: event.payload.localValue,
    remoteValue: event.payload.remoteValue,
  }
}

/** Open conflicts across every issue of a workspace, oldest first. */
export async function listWorkspaceSyncConflicts(projectId: string): Promise<OpenSyncConflict[]> {
  const db = getDb()
  const issueIds = new Set(
    (await db.issues.where("projectId").equals(projectId).primaryKeys()) as string[]
  )
  const events = await db.issueEvents
    .where("kind")
    .anyOf("sync_conflict", "sync_conflict_resolved")
    .toArray()
  return openFrom(events.filter((event) => issueIds.has(event.issueId))).sort((a, b) => a.ts - b.ts)
}

function openFrom(events: readonly IssueEvent[]): OpenSyncConflict[] {
  const resolved = new Set<string>()
  for (const event of events) {
    if (event.payload.kind === "sync_conflict_resolved") resolved.add(event.payload.conflictEventId)
  }
  return events
    .map(toOpenConflict)
    .filter(
      (conflict): conflict is OpenSyncConflict =>
        conflict !== null && !resolved.has(conflict.eventId)
    )
}

// ── recorded values ─────────────────────────────────────────────────────────

export function recordLocalValue(
  issue: Issue,
  field: IssueSyncField,
  context: {
    labelsById: ReadonlyMap<string, LabelRow>
    cycleOf: (cycleId: string) => IssueCycle | undefined
  }
): RecordedValue {
  if (field === "assignee") return issue.assignee ?? null
  if (field === "cycle") {
    if (!issue.cycleId) return null
    const name = context.cycleOf(issue.cycleId)?.name
    return { cycleId: issue.cycleId, ...(name ? { name } : {}) }
  }
  return (
    localFieldValue(issue, field, {
      providerId: "",
      labelsById: context.labelsById,
      cycleExternalIdOf: () => undefined,
    }) ?? null
  )
}

export function recordRemoteValue(
  value: RemoteFieldValue,
  field: IssueSyncField,
  context: {
    providerId: string
    cycleIdOf: (externalId: string) => string | undefined
    cycleOf: (cycleId: string) => IssueCycle | undefined
  }
): RecordedValue {
  if (field === "assignee") {
    return typeof value === "string" && value
      ? remoteAssigneeActor(context.providerId, value)
      : null
  }
  if (field === "cycle") {
    if (typeof value !== "string" || !value) return null
    const cycleId = context.cycleIdOf(value)
    const name = cycleId ? context.cycleOf(cycleId)?.name : undefined
    return { externalId: value, ...(cycleId ? { cycleId } : {}), ...(name ? { name } : {}) }
  }
  return value
}

function isActor(value: unknown): value is IssueActor {
  return Boolean(value) && typeof value === "object" && "kind" in (value as object)
}

function isRecordedCycle(value: unknown): value is RecordedCycle {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    ("cycleId" in (value as object) || "externalId" in (value as object))
  )
}

/** Whether a recorded value is what the issue holds now. */
function sameRecordedValue(field: IssueSyncField, a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null)
  }
  if (field === "assignee") {
    if (!isActor(a) || !isActor(b)) return false
    // Two people with no id ("Me") are told apart by nothing but the kind.
    return a.kind === b.kind && a.id === b.id
  }
  if (field === "cycle") {
    return isRecordedCycle(a) && isRecordedCycle(b) && a.cycleId === b.cycleId
  }
  const plain = (value: unknown) =>
    (typeof value === "string" ? value.trim() : value) as RemoteFieldValue
  return !fieldValuesDiffer(plain(a), plain(b))
}

/** Write a recorded value back as the person's own edit. Runs in the caller's transaction. */
async function restoreRecordedValue(
  issue: Issue,
  conflict: OpenSyncConflict,
  value: unknown,
  by: IssueActor
): Promise<RemoteFieldRefusal | null> {
  switch (conflict.field) {
    case "assignee":
      if (value !== null && !isActor(value)) return "invalid-value"
      await setIssueAssignee(issue.id, value, by)
      return null
    case "status":
      if (typeof value !== "string") return "invalid-value"
      return moveIssue({ id: issue.id, to: value as IssueStatus, by })
    case "cycle": {
      if (value === null) {
        await setIssueCycle(issue.id, null, by)
        return null
      }
      if (!isRecordedCycle(value)) return "invalid-value"
      const cycle = await findRecordedCycle(issue, conflict.provider, value)
      if (!cycle) return "cycle-not-found"
      await setIssueCycle(issue.id, cycle.id, by)
      return null
    }
    default:
      return applyRemoteField(issue, conflict.field, value as RemoteFieldValue, by, {
        record: false,
      })
  }
}

/** The recorded row, else the one that carries the same remote identity by now. */
async function findRecordedCycle(
  issue: Issue,
  provider: string,
  value: RecordedCycle
): Promise<IssueCycle | undefined> {
  const holds = (cycle: IssueCycle | undefined) =>
    cycle !== undefined &&
    cycle.projectId === issue.projectId &&
    (cycle.issueProjectId === undefined || cycle.issueProjectId === issue.issueProjectId)
  const db = getDb()
  const recorded = value.cycleId ? await db.issueCycles.get(value.cycleId) : undefined
  if (holds(recorded)) return recorded
  if (!value.externalId) return undefined
  return db.issueCycles
    .where("externalKeys")
    .equals(externalKeyOf({ provider, externalId: value.externalId }))
    .filter(holds)
    .first()
}

// ── resolution ──────────────────────────────────────────────────────────────

/** `current` keeps what the issue holds now, whichever side that came from. */
export type SyncConflictAnswer = "local" | "remote" | "current"

export type SyncConflictResolution =
  | { status: "resolved" }
  /** Answered before (in another window, on a phone). Nothing was written. */
  | { status: "already-resolved" }
  /** The field was edited since: nothing was written, and this is what it holds. */
  | { status: "changed"; currentValue: RecordedValue }
  /** The board refused the write; the conflict stays open. */
  | { status: "refused"; reason: RemoteFieldRefusal }

/**
 * Answer a conflict. The conflict, the field and the answer are read and
 * written in one transaction, so a stale page can neither answer twice nor
 * overwrite an edit made after the conflict was recorded.
 *
 * When the field no longer holds the side that won, the answer comes back
 * `changed` with the value it holds; passing that value as `seen` says the
 * person has now read it, and the answer applies to it.
 */
export async function resolveSyncConflict(
  conflict: Pick<OpenSyncConflict, "eventId">,
  answer: SyncConflictAnswer,
  by: IssueActor,
  seen?: { currentValue: unknown }
): Promise<SyncConflictResolution> {
  const db = getDb()
  return db.transaction(
    "rw",
    // Writing a kept value can also void an acceptance, inside this transaction.
    [...acceptanceScopeTables(db), db.issueCycles, db.labels],
    async (): Promise<SyncConflictResolution> => {
      const event = await db.issueEvents.get(conflict.eventId)
      const open = event ? toOpenConflict(event) : null
      const issue = open ? await db.issues.get(open.issueId) : undefined
      if (!open || !issue) return { status: "refused", reason: "issue-not-found" }
      const answered = await db.issueEvents
        .where("issueId")
        .equals(issue.id)
        .filter(
          ({ payload }) =>
            payload.kind === "sync_conflict_resolved" && payload.conflictEventId === open.eventId
        )
        .first()
      if (answered) return { status: "already-resolved" }

      const labels = await db.labels.bulkGet([...issue.labelIds])
      const cycle = issue.cycleId ? await db.issueCycles.get(issue.cycleId) : undefined
      const currentValue = recordLocalValue(issue, open.field, {
        labelsById: new Map(labels.flatMap((row) => (row ? [[row.id, row] as const] : []))),
        cycleOf: () => cycle,
      })
      const standing = seen
        ? seen.currentValue
        : open.winner === "local"
          ? open.localValue
          : open.remoteValue
      if (!sameRecordedValue(open.field, currentValue, standing)) {
        return { status: "changed", currentValue }
      }

      if (answer !== "current") {
        const value = answer === "local" ? open.localValue : open.remoteValue
        if (!sameRecordedValue(open.field, currentValue, value)) {
          const reason = await restoreRecordedValue(issue, open, value, by)
          if (reason) return { status: "refused", reason }
        }
      }
      if (answer !== "remote") await dropPendingInbound(issue.id, open)
      await appendIssueEvent({
        issueId: issue.id,
        payload: {
          kind: "sync_conflict_resolved",
          conflictEventId: open.eventId,
          kept: answer === "remote" ? "remote" : "local",
          by,
        },
      })
      return { status: "resolved" }
    }
  )
}

/** The person kept the local value, so the refused remote one is no longer waiting. */
async function dropPendingInbound(issueId: string, conflict: OpenSyncConflict): Promise<void> {
  const issue = await getDb().issues.get(issueId)
  for (const ref of issue?.externalRefs ?? []) {
    if (ref.provider !== conflict.provider) continue
    const entries = pendingInboundOf(ref)
    const left = entries.filter((entry) => entry.field !== conflict.field)
    if (left.length === entries.length) continue
    await touchIssueExternalRef(issueId, ref, { meta: withPendingInbound(ref.meta, left) })
  }
}

// ── refused remote changes ──────────────────────────────────────────────────

/** A remote change waiting because the board refused it. */
export interface WaitingRemoteChange {
  issueId: string
  provider: string
  /** The remote item, as its ref prints it. */
  label: string
  field: IssueSyncField
  value: string | null
  reason: string
  since: number
}

function waitingFrom(issue: Issue, ref: IssueExternalRef): WaitingRemoteChange[] {
  if (ref.departedAt !== undefined) return []
  return pendingInboundOf(ref).map((entry) => ({
    issueId: issue.id,
    provider: ref.provider,
    label: ref.label ?? ref.externalId,
    ...entry,
  }))
}

/** Remote changes no person or later sync has settled yet, oldest first. */
export async function listWaitingRemoteChanges(projectId: string): Promise<WaitingRemoteChange[]> {
  const issues = await getDb().issues.where("projectId").equals(projectId).toArray()
  return issues
    .flatMap((issue) => (issue.externalRefs ?? []).flatMap((ref) => waitingFrom(issue, ref)))
    .sort((a, b) => a.since - b.since)
}
