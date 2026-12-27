/**
 * Reconcile one binding (spec 2026-09-06, D1 and D2).
 *
 * For every remote item the provider reports:
 *   - no local issue carries its ref: create one (import) with the ref.
 *   - a local issue carries it: compare field by field.
 *       remote changed since the ref's last sync  = remoteUpdatedAt > syncedAt
 *       local changed since then                  = last non-sync event on that field
 *       both                                      = conflict, newer side wins,
 *                                                   the loser is recorded as an event
 *       only remote                               = apply remote
 *       only local                                = push (below)
 *       first reconciliation (no syncedAt)        = remote is authoritative
 *       a local value the remote has no word for  = stays, and is never pushed,
 *         (an agent, a local cycle)                 until the remote's own value moves
 *       remote value the board refuses            = kept on the ref as pending
 *                                                   (`./ref-meta.ts`), read again and
 *                                                   judged again on every later pass
 *
 * Then, for every local issue with a ref on this binding, the fields a person
 * changed since the last sync and that the remote did not overwrite go to the
 * provider's `push` in one patch. A queued push (approval gate) leaves the ref
 * untouched so the next pass repeats it under the same idempotency key; the
 * key names the edit (`pushIdempotencyKey`), so a later edit back to values
 * sent before is a new write. A write that ended for good is an
 * `IssueSyncPushError`: `refused` leaves the edit unsent, `failed` fails the
 * pass and retries the edit under a new key after the core's backoff.
 *
 * Cycles come first so `cycleIdOf` can resolve while items are applied.
 * Links (pull requests) come last and only add refs; the ones already on the
 * board are then observed by their exact id.
 */

import {
  captureIssueSyncSource,
  assertIssueSyncSource,
  issueResourceProvenance,
  resolveIssueSyncSource,
} from "./kept-copy-source"
import {
  KeptCopySourceError,
  recordKeptCopySourceFailure,
} from "@/lib/docs-providers/kept-copy-source"
import {
  createIssueWithResult,
  linkIssueExternal,
  recordIssuePullRequestChecks,
  recordIssuePullRequestState,
  touchIssueExternalRef,
  setIssueExternalRefDeparted,
  adoptIssueExternalRefBinding,
} from "@/lib/db/issues"
import { createIssueCycle, listIssueCycles, updateIssueCycle } from "@/lib/db/issue-cycles"
import { listLabels } from "@/lib/db/labels"
import { getDb } from "@/lib/db/schema"
import { getIntegrationAccount } from "@/lib/db/integrations"
import { appendIssueEvent, listIssueEventsSince } from "@/lib/db/issue-events"
import type {
  Issue,
  IssueCycle,
  IssueEvent,
  IssueExternalRef,
  IssueStatus,
  IssueSyncField,
} from "@cognia/plugin-contract/types/issues/index"
import {
  externalKeyOf,
  ISSUE_SYNC_FIELDS,
  isSyncActor,
  statusCategoryOf,
  syncActorFor,
} from "@cognia/plugin-contract/types/issues/index"
import { HOST_BACKGROUND } from "@/lib/plugin/core/invocation-identity"
import { runExternalSync } from "@/lib/external-services/sync/core"
import type { ExternalSyncTarget, ExternalSyncDriver } from "@/lib/external-services/sync/types"
import type { LabelRow } from "@/types/labels"
import {
  applyRemoteField,
  ensureIssueLabels,
  fieldValuesDiffer,
  localFieldValue,
  remoteAssigneeActor,
  remoteFieldValue,
  type RemoteFieldValue,
} from "./apply"
import { recordLocalValue, recordRemoteValue } from "./conflicts"
import { lastLocalChangeAt, localEditorOf } from "./field-clock"
import {
  isObservedField,
  observedMeta,
  observedRemote,
  PENDING_INBOUND_META,
  pendingInboundOf,
  withPendingInbound,
  type PendingInbound,
} from "./ref-meta"
import {
  IssueSyncPushError,
  type IssueSyncBinding,
  type IssueSyncProvider,
  type ReconcileOutcome,
  type RemoteCycle,
  type RemoteIssue,
  type RemoteLink,
  type RemotePatch,
  type PullPage,
} from "./types"

export interface ReconcileOptions {
  credentialContext?: import("@/lib/execution/personal-credential").PersonalCredentialContext
  full?: boolean
  now?: () => number
  signal?: AbortSignal
}

/**
 * What a remote that only knows open versus closed can tell apart. `todo` and
 * `in_progress` are both "open" to it, so a coarse compare treats them as one.
 */
export function coarseStatusBucket(status: IssueStatus): "open" | "done" | "canceled" {
  const category = statusCategoryOf(status)
  if (category === "completed") return "done"
  if (category === "canceled") return "canceled"
  return "open"
}

/** `IssueExternalRef.meta` key: deliveries of the pending edit that failed for good. */
const PUSH_RETRY_META = "pushRetry"

function pushRetryOf(ref: IssueExternalRef): number {
  const value = ref.meta?.[PUSH_RETRY_META]
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0
}

/** Which edit a push carries, beyond the values it sends. */
export interface PushGeneration {
  /** The ref's `syncedAt` the patch was computed against; every applied push moves it. */
  syncedAt: number | undefined
  /** Latest local change per field since `syncedAt` (`lastLocalChangeAt`). */
  changedAt: ReadonlyMap<IssueSyncField, number>
  /** Deliveries of this edit that failed for good (`meta.pushRetry`). */
  retry: number
}

/**
 * The broker deduplicates writes by this key and replays the first job's
 * result, so it names the EDIT, not just the values: the same pending edit
 * re-sent on a later pass (a queued write awaiting approval) keeps its key,
 * while a new edit that happens to carry values sent before (A → B → A → B)
 * gets a new one, as does a retry after a write failed for good.
 */
export function pushIdempotencyKey(
  issueId: string,
  patch: RemotePatch,
  generation: PushGeneration
): string {
  const keys = (Object.keys(patch) as Array<keyof RemotePatch>).sort()
  const fields = [...patchFields(patch)].sort()
  const body = JSON.stringify({
    patch: keys.map((key) => [key, patch[key] ?? null]),
    syncedAt: generation.syncedAt ?? null,
    changedAt: fields.map((field) => [field, generation.changedAt.get(field) ?? null]),
    retry: generation.retry,
  })
  let hash = 0
  for (let i = 0; i < body.length; i += 1) hash = (hash * 31 + body.charCodeAt(i)) | 0
  return `issue-sync:${issueId}:${(hash >>> 0).toString(16)}`
}

async function upsertCycles(
  binding: IssueSyncBinding,
  cycles: readonly RemoteCycle[],
  signal?: AbortSignal
): Promise<Map<string, string>> {
  const byExternalId = new Map<string, string>()
  // An external record may be imported into more than one workspace. Never
  // let a global ref lookup transfer one workspace's planning row to another.
  const owned = (await listIssueCycles({ projectId: binding.projectId })).filter(
    (cycle) => cycle.issueProjectId === binding.issueProjectId
  )
  for (const remote of cycles) {
    signal?.throwIfAborted()
    const matches = (externalId: string) =>
      owned.find((cycle) =>
        cycle.externalRefs.some(
          (ref) =>
            ref.provider === binding.providerId &&
            ref.externalId === externalId &&
            ref.meta?.binding === binding.key
        )
      )
    const existing =
      matches(remote.externalId) ??
      remote.legacyExternalIds?.map(matches).find((cycle) => cycle !== undefined)
    const ref: IssueExternalRef = {
      provider: binding.providerId,
      externalId: remote.externalId,
      ...(remote.url ? { url: remote.url } : {}),
      meta: { binding: binding.key },
    }
    if (existing) {
      await updateIssueCycle(existing.id, {
        name: remote.name,
        ...(remote.status ? { status: remote.status } : {}),
        startsAt: remote.startsAt ?? null,
        endsAt: remote.endsAt ?? null,
        externalRefs: [
          ...existing.externalRefs.filter(
            (r) =>
              externalKeyOf(r) !== externalKeyOf(ref) &&
              !(
                r.provider === binding.providerId &&
                r.meta?.binding === binding.key &&
                remote.legacyExternalIds?.includes(r.externalId)
              )
          ),
          ref,
        ],
      })
      byExternalId.set(remote.externalId, existing.id)
    } else {
      const created = await createIssueCycle({
        projectId: binding.projectId,
        issueProjectId: binding.issueProjectId,
        kind: remote.kind,
        name: remote.name,
        ...(remote.status ? { status: remote.status } : {}),
        ...(remote.startsAt !== undefined ? { startsAt: remote.startsAt } : {}),
        ...(remote.endsAt !== undefined ? { endsAt: remote.endsAt } : {}),
        externalRefs: [ref],
      })
      owned.push(created)
      byExternalId.set(remote.externalId, created.id)
    }
  }
  return byExternalId
}

function refOf(
  issue: Issue,
  binding: IssueSyncBinding,
  externalId: string
): IssueExternalRef | undefined {
  return (issue.externalRefs ?? []).find(
    (ref) =>
      ref.provider === binding.providerId &&
      ref.externalId === externalId &&
      ref.meta?.binding === binding.key
  )
}

/**
 * Does a newly imported item land in triage? Only when its binding opted in
 * (`GithubRepoSyncSettings.triageNewIssues`) and the item is open and nobody
 * is assigned: a closed item has nothing to decide, an assigned one was
 * already decided remotely.
 */
export function triageOnImport(
  binding: Pick<IssueSyncBinding, "resource">,
  remote: Pick<RemoteIssue, "status" | "assigneeLabel">
): boolean {
  const resource = binding.resource
  if (resource.kind !== "github-repo" || resource.sync?.triageNewIssues !== true) return false
  const category = statusCategoryOf(remote.status)
  return (category === "unstarted" || category === "started") && !remote.assigneeLabel
}

async function importRemote(
  binding: IssueSyncBinding,
  remote: RemoteIssue,
  cycleIdOf: (externalId: string) => string | undefined,
  now: number,
  signal?: AbortSignal
): Promise<{ issue: Issue; created: boolean }> {
  const by = syncActorFor(binding.providerId)
  const labels = remote.labels?.length ? await ensureIssueLabels(remote.labels, signal) : []
  const cycleId = remote.cycleExternalId ? cycleIdOf(remote.cycleExternalId) : undefined
  signal?.throwIfAborted()
  const observed = observedMeta({
    ...(remote.assigneeLabel !== undefined ? { assignee: remote.assigneeLabel || null } : {}),
    ...(remote.cycleExternalId !== undefined ? { cycle: remote.cycleExternalId || null } : {}),
  })
  // A milestone this board has no row for yet is a gap, not "no milestone".
  const pending: PendingInbound[] =
    remote.cycleExternalId && !cycleId
      ? [
          {
            field: "cycle",
            value: remote.cycleExternalId,
            reason: "cycle-not-found",
            since: now,
          },
        ]
      : []
  return createIssueWithResult({
    projectId: binding.projectId,
    issueProjectId: binding.issueProjectId,
    title: remote.title,
    ...(remote.description ? { description: remote.description } : {}),
    status: remote.status,
    ...(remote.priority ? { priority: remote.priority } : {}),
    ...(remote.assigneeLabel
      ? { assignee: remoteAssigneeActor(binding.providerId, remote.assigneeLabel) }
      : {}),
    createdBy: by,
    labelIds: labels.map((row) => row.id),
    ...(typeof remote.dueDate === "number" ? { dueDate: remote.dueDate } : {}),
    ...(typeof remote.estimate === "number" ? { estimate: remote.estimate } : {}),
    ...(cycleId ? { cycleId } : {}),
    ...(triageOnImport(binding, remote) ? { triage: "pending" as const } : {}),
    externalRefs: [
      {
        provider: binding.providerId,
        externalId: remote.externalId,
        ...(remote.url ? { url: remote.url } : {}),
        ...(remote.label ? { label: remote.label } : {}),
        syncedAt: now,
        remoteUpdatedAt: remote.remoteUpdatedAt,
        meta: withPendingInbound(
          { ...(remote.meta ?? {}), ...observed, binding: binding.key },
          pending
        ),
      },
    ],
  })
}

interface FieldContext {
  providerId: string
  cycleOf: (cycleId: string) => IssueCycle | undefined
  labelsById: Map<string, LabelRow>
  cycleExternalIdOf: (cycleId: string) => string | undefined
  cycleIdOf: (externalId: string) => string | undefined
}

async function buildFieldContext(binding: IssueSyncBinding): Promise<FieldContext> {
  const labels = await listLabels("issue")
  const cycles = await listIssueCycles({ projectId: binding.projectId })
  const externalByCycleId = new Map<string, string>()
  const cycleIdByExternal = new Map<string, string>()
  for (const cycle of cycles) {
    for (const ref of cycle.externalRefs) {
      // Another repository's milestone is as unknown to this one as a cycle
      // that lives only here.
      if (ref.provider !== binding.providerId || ref.meta?.binding !== binding.key) continue
      externalByCycleId.set(cycle.id, ref.externalId)
      if (cycle.issueProjectId === binding.issueProjectId) {
        cycleIdByExternal.set(ref.externalId, cycle.id)
      }
    }
  }
  const cyclesById = new Map(cycles.map((cycle) => [cycle.id, cycle]))
  return {
    providerId: binding.providerId,
    cycleOf: (id) => cyclesById.get(id),
    labelsById: new Map(labels.map((row) => [row.id, row])),
    cycleExternalIdOf: (id) => externalByCycleId.get(id),
    cycleIdOf: (externalId) => cycleIdByExternal.get(externalId),
  }
}

/** Reload the row after writers touched it. */
async function fresh(issueId: string): Promise<Issue | undefined> {
  return getDb().issues.get(issueId)
}

/** One read of a linked issue: its fields, its ref, and what changed since. */
interface SyncSnapshot {
  issue: Issue
  ref: IssueExternalRef
  /** Entries since the ref's `syncedAt`, plus the conflicts any of them answers. */
  events: IssueEvent[]
}

/**
 * Read an issue and its trail in one transaction. A value sent and the
 * watermark that says it was sent have to come from the same read: an edit
 * between two reads would be stamped as sent without ever being.
 */
async function readSnapshot(
  binding: IssueSyncBinding,
  issueId: string,
  externalId: string
): Promise<SyncSnapshot | undefined> {
  const db = getDb()
  return db.transaction("r", db.issues, db.issueEvents, async () => {
    const issue = await db.issues.get(issueId)
    const ref = issue && refOf(issue, binding, externalId)
    if (!issue || !ref) return undefined
    const events = await listIssueEventsSince(new Map([[issueId, ref.syncedAt ?? 0]]))
    const known = new Set(events.map((event) => event.id))
    const answered = events.flatMap(({ payload }) =>
      payload.kind === "sync_conflict_resolved" && !known.has(payload.conflictEventId)
        ? [payload.conflictEventId]
        : []
    )
    const conflicts = answered.length > 0 ? await db.issueEvents.bulkGet(answered) : []
    return {
      issue,
      ref,
      events: [...conflicts.filter((event): event is IssueEvent => event !== undefined), ...events],
    }
  })
}

/**
 * The time a snapshot may be stamped as synced. The trail's clock is
 * monotonic and may run a millisecond ahead of the wall clock, so an edit made
 * just before this pass can carry a ts later than `stamp`: it must be covered,
 * or it looks new again next time and is pushed twice. `stamp` must have been
 * taken before the snapshot was read, so an edit after it stays uncovered.
 */
function watermarkOf(snapshot: SyncSnapshot, stamp: number): number {
  return snapshot.events.reduce((max, event) => Math.max(max, event.ts), stamp)
}

async function reconcileItem(
  binding: IssueSyncBinding,
  provider: IssueSyncProvider,
  snapshot: SyncSnapshot,
  remote: RemoteIssue,
  context: FieldContext,
  now: number,
  tally: ReconcileOutcome,
  signal?: AbortSignal
): Promise<{ patch: RemotePatch; meta: NonNullable<IssueExternalRef["meta"]> }> {
  const by = syncActorFor(binding.providerId, provider.label)
  const { ref } = snapshot
  const syncedAt = ref.syncedAt
  const itemChanged = syncedAt === undefined || remote.remoteUpdatedAt > syncedAt
  signal?.throwIfAborted()

  const patch: RemotePatch = {}
  const waitingBefore = new Map(pendingInboundOf(ref).map((entry) => [entry.field, entry]))
  const waiting: PendingInbound[] = []
  const observed: Parameters<typeof observedMeta>[0] = {}
  let touched = false

  for (const field of ISSUE_SYNC_FIELDS) {
    const remoteValue = remoteFieldValue(remote, field)
    if (remoteValue === undefined || !provider.pullFields.includes(field)) continue
    const lastSeen = isObservedField(field) ? observedRemote(ref, field) : undefined
    if (isObservedField(field)) observed[field] = (remoteValue as string | null) || null

    const equal = (value: RemoteFieldValue | undefined) =>
      value !== undefined &&
      (!fieldValuesDiffer(value, remoteValue) ||
        (field === "status" &&
          remote.coarseStatus === true &&
          coarseStatusBucket(value as IssueStatus) ===
            coarseStatusBucket(remoteValue as IssueStatus)))
    if (equal(localFieldValue(snapshot.issue, field, context))) continue

    // The sides differ, so decide on the row as it is now: an earlier field's
    // write, or an edit made meanwhile, is newer than the snapshot.
    const current = await readSnapshot(binding, snapshot.issue.id, ref.externalId)
    signal?.throwIfAborted()
    if (!current) continue
    const localValue = localFieldValue(current.issue, field, context)
    if (equal(localValue)) continue

    const held = waitingBefore.get(field)
    // A refused remote change is overruled by a person's later edit only. The
    // run it waited for hands its column back when it ends, which decides
    // nothing about the change.
    const localChangedAt = lastLocalChangeAt(
      current.events,
      syncedAt ?? 0,
      held ? "person" : undefined
    ).get(field)
    const remoteMoved =
      held !== undefined ||
      (lastSeen === undefined ? itemChanged : lastSeen !== ((remoteValue as string | null) || null))
    const localOnly = localValue === undefined
    // Nothing on the remote asks for a change, and it has no word for ours.
    if (localOnly && !(lastSeen !== undefined && remoteMoved)) continue

    let winner: "local" | "remote"
    let conflict = false
    if (localChangedAt === undefined) {
      // Only the remote moved (or nothing did and this is the first pass). A
      // local-only value was somebody's choice all the same, so replacing it
      // is recorded for a person to undo.
      winner = "remote"
      conflict = localOnly
    } else if (!remoteMoved) {
      winner = "local"
    } else {
      conflict = true
      winner = remote.remoteUpdatedAt > localChangedAt ? "remote" : "local"
    }

    let refused = false
    if (winner === "remote") {
      signal?.throwIfAborted()
      const refusal = await applyRemoteField(current.issue, field, remoteValue, by, {
        provider: binding.providerId,
        cycleIdOf: context.cycleIdOf,
        signal,
      })
      if (refusal === null) touched = true
      else {
        refused = true
        // A value the field can never hold is not waiting for anything.
        if (refusal !== "invalid-value") {
          waiting.push({
            field,
            value: Array.isArray(remoteValue) ? remoteValue.join(", ") : printable(remoteValue),
            reason: refusal,
            since: held?.since ?? now,
          })
        }
      }
    } else if (localValue !== undefined && provider.pushFields.includes(field) && provider.push) {
      addToPatch(patch, field, localValue)
    }
    if (conflict) {
      // The trail names the side that actually stands. A newer remote value
      // the board refused (a run owns the status, an acceptance hold) left
      // the local one in place; recording "remote" would let a person's
      // "keep remote" close the conflict without writing anything.
      const payload = {
        kind: "sync_conflict" as const,
        provider: binding.providerId,
        field,
        winner: refused ? ("local" as const) : winner,
        localValue: recordLocalValue(current.issue, field, context),
        remoteValue: recordRemoteValue(remoteValue, field, context),
        by,
      }
      // A push still waiting for approval leaves the watermark behind, so the
      // same two values meet again on every pass until it lands.
      const known = current.events.some(
        (event) =>
          event.payload.kind === "sync_conflict" &&
          JSON.stringify(event.payload) === JSON.stringify(payload)
      )
      if (!known) {
        await appendIssueEvent({ issueId: current.issue.id, payload })
        tally.conflicts += 1
      }
    }
  }

  // Fields the remote item did not carry (a provider that only reports what
  // it stores) but a person changed locally still go out.
  for (const [field] of lastLocalChangeAt(snapshot.events, syncedAt ?? 0)) {
    if (remoteFieldValue(remote, field) !== undefined) continue
    if (!provider.pushFields.includes(field) || !provider.push) continue
    const value = localFieldValue(snapshot.issue, field, context)
    if (value !== undefined) addToPatch(patch, field, value)
  }

  if (touched) tally.updated += 1
  return {
    patch,
    meta: withPendingInbound({ ...(remote.meta ?? {}), ...observedMeta(observed) }, waiting),
  }
}

function printable(value: RemoteFieldValue): string | null {
  return value === null ? null : String(value)
}

function addToPatch(patch: RemotePatch, field: IssueSyncField, value: RemoteFieldValue): void {
  switch (field) {
    case "title":
      if (typeof value === "string") patch.title = value
      break
    case "description":
      patch.description = typeof value === "string" ? value : null
      break
    case "status":
      if (typeof value === "string") patch.status = value as RemotePatch["status"]
      break
    case "priority":
      if (typeof value === "string") patch.priority = value as RemotePatch["priority"]
      break
    case "labels":
      patch.labels = Array.isArray(value) ? value : []
      break
    case "dueDate":
      patch.dueDate = typeof value === "number" ? value : null
      break
    case "estimate":
      patch.estimate = typeof value === "number" ? value : null
      break
    case "cycle":
      patch.cycleExternalId = typeof value === "string" ? value : null
      break
    case "assignee":
      patch.assignee = typeof value === "string" && value ? value : null
      break
  }
}

/** The synced fields a patch carries. */
function patchFields(patch: RemotePatch): Set<IssueSyncField> {
  return new Set(
    (Object.keys(patch) as Array<keyof RemotePatch>).map((key): IssueSyncField =>
      key === "cycleExternalId" ? "cycle" : key
    )
  )
}

async function pushPatch(
  binding: IssueSyncBinding,
  provider: IssueSyncProvider,
  /** The read `patch` was built from: it names the edit and its author. */
  { issue, ref, events }: SyncSnapshot,
  patch: RemotePatch,
  syncedAt: number,
  tally: ReconcileOutcome,
  credentialContext?: import("@/lib/execution/personal-credential").PersonalCredentialContext,
  signal?: AbortSignal
): Promise<void> {
  if (!provider.push || ref.departedAt !== undefined || Object.keys(patch).length === 0) return
  const by = syncActorFor(binding.providerId, provider.label)
  const since = ref.syncedAt ?? 0
  // A person's own edits go out as that person's write; anything an agent
  // or a team changed is left to the outbound policy (ADR-0239).
  const editedBy = localEditorOf(events, since, patchFields(patch))
  const retry = pushRetryOf(ref)
  const idempotencyKey = pushIdempotencyKey(issue.id, patch, {
    syncedAt: ref.syncedAt,
    changedAt: lastLocalChangeAt(events, since),
    retry,
  })
  signal?.throwIfAborted()
  const source = await assertIssueSyncSource(binding)
  const writeBinding = source ? { ...binding, connectionRef: source.id } : binding
  let outcome: Awaited<ReturnType<NonNullable<IssueSyncProvider["push"]>>>
  try {
    outcome = await provider.push(writeBinding, ref, patch, issue, {
      credentialContext: credentialContext ?? HOST_BACKGROUND,
      idempotencyKey,
      by,
      editedBy,
      signal,
    })
  } catch (error) {
    if (!(error instanceof IssueSyncPushError)) throw error
    await assertIssueSyncSource(writeBinding)
    signal?.throwIfAborted()
    if (error.reason === "refused") {
      // A person's no: the edit stays unsent and the ref untouched, so the
      // next pass replays this decision under the same key instead of asking
      // again. A new edit of these fields is a new key, and asks.
      tally.refused += 1
      return
    }
    // Failed for good: the next pass, after the core's backoff, sends this
    // edit as a new write rather than replaying the dead job forever.
    await touchSyncRef(binding, issue.id, ref.externalId, {
      meta: { [PUSH_RETRY_META]: retry + 1 },
    })
    throw error
  }
  await assertIssueSyncSource(writeBinding)
  signal?.throwIfAborted()
  if (outcome.status === "queued") {
    tally.queued += 1
    return
  }
  tally.pushed += 1
  await touchSyncRef(
    binding,
    issue.id,
    ref.externalId,
    {
      syncedAt,
      ...(outcome.remoteUpdatedAt !== undefined
        ? { remoteUpdatedAt: outcome.remoteUpdatedAt }
        : ref.remoteUpdatedAt !== undefined
          ? { remoteUpdatedAt: ref.remoteUpdatedAt }
          : {}),
      // The remote now holds what was sent.
      meta: observedMeta({
        ...(patch.assignee !== undefined ? { assignee: patch.assignee } : {}),
        ...(patch.cycleExternalId !== undefined ? { cycle: patch.cycleExternalId } : {}),
      }),
    },
    [PUSH_RETRY_META]
  )
}

async function linkRemote(
  binding: IssueSyncBinding,
  links: readonly RemoteLink[],
  tally: ReconcileOutcome,
  signal?: AbortSignal
): Promise<void> {
  if (links.length === 0) return
  const db = getDb()
  const byIdentifier = new Map<string, Issue>()
  const byExternalKey = new Map<string, Issue[]>()
  // Only what the links name, and only this binding's workspace.
  const identifiers = new Set(
    links.flatMap((link) => link.mentionsIdentifiers.map((identifier) => identifier.toUpperCase()))
  )
  const keys = new Set(
    links.flatMap((link) => [
      externalKeyOf(link),
      ...link.mentionsExternalIds.map((externalId) =>
        externalKeyOf({ provider: binding.providerId, externalId })
      ),
    ])
  )
  const inWorkspace = (issue: Issue) => issue.projectId === binding.projectId
  const [named, keyed] = await Promise.all([
    db.issues
      .where("identifier")
      .anyOf([...identifiers])
      .filter(inWorkspace)
      .toArray(),
    db.issues
      .where("externalKeys")
      .anyOf([...keys])
      .distinct()
      .filter(inWorkspace)
      .toArray(),
  ])
  // One object per issue, whichever index found it: the loop below keeps its
  // `externalKeys` current as it links.
  const found = new Map<string, Issue>()
  for (const row of [...named, ...keyed]) {
    if (found.has(row.id)) continue
    found.set(row.id, row)
    byIdentifier.set(row.identifier.toUpperCase(), row)
    for (const key of row.externalKeys ?? []) {
      const list = byExternalKey.get(key)
      if (list) list.push(row)
      else byExternalKey.set(key, [row])
    }
  }
  const by = syncActorFor(binding.providerId)
  for (const link of links) {
    const targets = new Map<string, Issue>()
    for (const identifier of link.mentionsIdentifiers) {
      const issue = byIdentifier.get(identifier.toUpperCase())
      if (issue) targets.set(issue.id, issue)
    }
    for (const externalId of link.mentionsExternalIds) {
      const key = externalKeyOf({ provider: binding.providerId, externalId })
      for (const issue of byExternalKey.get(key) ?? []) {
        targets.set(issue.id, issue)
      }
    }
    // A pull request already linked to other issues (by an earlier pass, or
    // by the run that opened it) still gets its state recorded there.
    if (link.prState || link.ciState || link.headSha) {
      for (const issue of byExternalKey.get(externalKeyOf(link)) ?? []) {
        targets.set(issue.id, issue)
      }
    }
    for (const issue of targets.values()) {
      signal?.throwIfAborted()
      const linkKey = externalKeyOf({ provider: link.provider, externalId: link.externalId })
      const already = (issue.externalKeys ?? []).includes(linkKey)
      if (!already) {
        await linkIssueExternal(
          issue.id,
          {
            provider: link.provider,
            externalId: link.externalId,
            ...(link.url ? { url: link.url } : {}),
            ...(link.label ? { label: link.label } : {}),
            meta: { binding: binding.key },
          },
          by
        )
        // Keep in-memory index fresh for subsequent links in this same batch.
        const updatedKeys = [...(issue.externalKeys ?? []), linkKey]
        issue.externalKeys = updatedKeys
        const list = byExternalKey.get(linkKey)
        if (list) list.push(issue)
        else byExternalKey.set(linkKey, [issue])
        tally.linked += 1
      }
      if (link.prState) {
        signal?.throwIfAborted()
        await recordIssuePullRequestState(issue.id, link.externalId, link.prState, by)
      }
      if (link.ciState || link.headSha) {
        signal?.throwIfAborted()
        await recordIssuePullRequestChecks(
          issue.id,
          link.externalId,
          link.ciState,
          by,
          link.headSha
        )
      }
    }
  }
}

/** One stored target per local container binding, including plugin purge ownership. */
export function issueSyncTarget(binding: IssueSyncBinding): ExternalSyncTarget {
  const plugin = /^plugin:([^/]+)\//.exec(binding.providerId)
  return {
    key: `issues:${binding.issueProjectId}:${binding.key}`,
    owner: plugin ? `plugin:${plugin[1]}` : "host",
    ...(binding.connectionRef ? { connectionRef: binding.connectionRef } : {}),
  }
}

/** Serialize the ref version check with its lifecycle event, independently of sync exclusion. */
async function observeIssueSyncRef(
  binding: IssueSyncBinding,
  issueId: string,
  externalId: string,
  observation: { departedAt: number; departedRemoteAt?: number } | { remoteUpdatedAt: number },
  options: { signal?: AbortSignal; label?: string } = {}
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    options.signal?.throwIfAborted()
    const issue = await db.issues.get(issueId)
    if (
      !issue ||
      issue.projectId !== binding.projectId ||
      issue.issueProjectId !== binding.issueProjectId
    )
      return false
    const ref = refOf(issue, binding, externalId)
    if (!ref) return false
    const identity = { ...ref, binding: binding.key }
    const by = syncActorFor(binding.providerId, options.label)
    if ("departedAt" in observation) {
      if (observation.departedRemoteAt !== undefined) {
        const previous = ref.meta?.departedRemoteAt
        await touchIssueExternalRef(issueId, ref, {
          meta: {
            ...(ref.meta ?? {}),
            departedRemoteAt: Math.max(
              typeof previous === "number" ? previous : -Infinity,
              observation.departedRemoteAt
            ),
          },
        })
      }
      const changed = await setIssueExternalRefDeparted(
        issueId,
        identity,
        observation.departedAt,
        by
      )
      options.signal?.throwIfAborted()
      return changed
    }
    if (ref.departedAt === undefined) return true
    const barrier = ref.meta?.departedRemoteAt
    if (typeof barrier === "number" && !(observation.remoteUpdatedAt > barrier)) return false
    // Scan-originated tombstones have no remote version and retain the existing return rule.
    await setIssueExternalRefDeparted(issueId, identity, undefined, by)
    const meta = { ...(ref.meta ?? {}) }
    delete meta.departedRemoteAt
    await touchIssueExternalRef(issueId, ref, { meta })
    options.signal?.throwIfAborted()
    return true
  })
}

/**
 * A webhook may update metadata while an outbound request is in flight.
 * `dropMeta` removes engine bookkeeping that no longer applies.
 */
async function touchSyncRef(
  binding: IssueSyncBinding,
  issueId: string,
  externalId: string,
  patch: Pick<IssueExternalRef, "syncedAt" | "remoteUpdatedAt" | "meta">,
  dropMeta: readonly string[] = []
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.issues, async () => {
    const issue = await db.issues.get(issueId)
    const current = issue && refOf(issue, binding, externalId)
    if (!current || current.departedAt !== undefined) return
    const meta: NonNullable<IssueExternalRef["meta"]> = {
      ...(current.meta ?? {}),
      ...(patch.meta ?? {}),
      binding: binding.key,
    }
    for (const key of dropMeta) delete meta[key]
    await touchIssueExternalRef(issueId, current, { ...patch, meta })
  })
}

/** Authoritative webhook departures bypass remote confirmation, sharing the engine's transition writer. */
export async function tombstoneIssueSyncRefs(
  binding: IssueSyncBinding,
  ids: readonly string[],
  options: {
    signal?: AbortSignal
    now?: () => number
    label?: string
    departedRemoteAt?: number
    /** Host event identity; portable repository names alone do not establish ownership. */
    eventAccount?: { pluginId: string; integrationAccountId: string }
  } = {}
): Promise<number> {
  const acceptsSource = async () => {
    try {
      const source = await assertIssueSyncSource(binding)
      const expected = source?.id ?? binding.connectionRef
      if (expected && options.eventAccount) {
        const account = await getIntegrationAccount(
          options.eventAccount.pluginId,
          options.eventAccount.integrationAccountId
        )
        if (!account || account.enabled === false || account.connectionId !== expected) return false
      }
      return true
    } catch (error) {
      if (error instanceof KeptCopySourceError) return false
      throw error
    }
  }
  if (!(await acceptsSource())) return 0
  const requested = new Set(ids)
  let count = 0
  const db = getDb()
  const issues = await db.issues.where("projectId").equals(binding.projectId).toArray()
  for (const issue of issues) {
    if (issue.issueProjectId !== binding.issueProjectId) continue
    for (const ref of issue.externalRefs ?? []) {
      if (
        ref.provider !== binding.providerId ||
        ref.meta?.binding !== binding.key ||
        !requested.has(ref.externalId)
      )
        continue
      options.signal?.throwIfAborted()
      if (!(await acceptsSource())) return count
      const observe = () =>
        observeIssueSyncRef(
          binding,
          issue.id,
          ref.externalId,
          {
            departedAt: (options.now ?? Date.now)(),
            ...(options.departedRemoteAt !== undefined
              ? { departedRemoteAt: options.departedRemoteAt }
              : {}),
          },
          options
        )
      // Webhooks bypass the sync lease: serialize their final authority check
      // with the departure write and event against disconnect/grant teardown.
      const changed = options.eventAccount
        ? await db.transaction(
            "rw",
            [
              db.issues,
              db.issueEvents,
              db.issueProjects,
              db.remoteDocumentConnections,
              db.authConnections,
              db.integrationAccounts,
              db.serviceConnections,
              db.capabilityGrants,
              db.integrationAudit,
            ],
            async () => ((await acceptsSource()) ? observe() : false)
          )
        : await observe()
      if (changed) count += 1
    }
  }
  return count
}

/** A sync started with no network defers without resolving credentials. */
export function isSyncOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

/**
 * Offline, a run keeps the credential identity its stored checkpoint already
 * carries: resolving a new one may need a request (an App token does).
 */
export async function adoptStoredSyncIdentity(target: ExternalSyncTarget): Promise<void> {
  const stored = await getDb().externalSyncCursors.get(target.key)
  if (stored?.owner === target.owner) target.connectionRef = stored.connectionRef
}

/**
 * A first offline request stores a deferral with no credential identity or
 * checkpoint. Once the real identity is known, replace only that empty
 * deferral; one with a cursor or generation keeps its identity.
 */
export async function clearEmptyOfflineDeferral(target: ExternalSyncTarget): Promise<void> {
  const table = getDb().externalSyncCursors
  await getDb().transaction("rw", table, async () => {
    const stored = await table.get(target.key)
    if (
      stored?.owner === target.owner &&
      stored.deferredOffline &&
      !stored.cursor &&
      !stored.generation &&
      stored.connectionRef !== target.connectionRef
    )
      await table.delete(target.key)
  })
}

export async function prepareIssueSync(
  binding: IssueSyncBinding,
  provider: IssueSyncProvider,
  options: ReconcileOptions = {}
) {
  const credentialContext = options.credentialContext ?? HOST_BACKGROUND
  const sourceConnection = await resolveIssueSyncSource(binding)
  if (sourceConnection) binding = { ...binding, connectionRef: sourceConnection.id }
  const now = options.now ?? Date.now
  const tally: ReconcileOutcome = {
    binding,
    status: "completed",
    pages: 0,
    tombstoned: 0,
    created: 0,
    updated: 0,
    pushed: 0,
    queued: 0,
    refused: 0,
    conflicts: 0,
    linked: 0,
    cycles: 0,
    notModified: true,
    truncated: false,
  }
  const target = issueSyncTarget(binding)
  if (isSyncOffline()) {
    await adoptStoredSyncIdentity(target)
  } else if (!options.signal?.aborted && provider.prepare) {
    const prepared = await provider.prepare(binding, credentialContext)
    provider = prepared.provider
    if (prepared.connectionRef) target.connectionRef = prepared.connectionRef
    if (target.connectionRef) {
      const consumerPluginId =
        prepared.consumerPluginId ?? /^plugin:([^/]+)\//.exec(binding.providerId)?.[1]
      await captureIssueSyncSource(
        binding,
        target.connectionRef,
        consumerPluginId,
        prepared.consumerKind
      )
    }
    await clearEmptyOfflineDeferral(target)
  }
  const mentioned = new Set<string>()
  const ownedIssues = async () =>
    (await getDb().issues.where("issueProjectId").equals(binding.issueProjectId).toArray()).filter(
      (issue) => issue.projectId === binding.projectId
    )
  const ownsRef = (ref: IssueExternalRef) =>
    ref.provider === binding.providerId &&
    ref.meta?.binding === binding.key &&
    ref.departedAt === undefined
  // Which refs exist and what they were last stamped with, read once per run.
  // A decision about one of them always takes its own snapshot.
  let linkedRefs: Promise<Array<{ issueId: string; ref: IssueExternalRef }>> | undefined
  const linked = () =>
    (linkedRefs ??= ownedIssues().then((issues) =>
      issues.flatMap((issue) =>
        (issue.externalRefs ?? []).filter(ownsRef).map((ref) => ({ issueId: issue.id, ref }))
      )
    ))
  const waitingIds = async () =>
    (await linked()).flatMap(({ ref }) =>
      pendingInboundOf(ref).length > 0 ? [ref.externalId] : []
    )
  // Links the pull already read completely, by external key.
  const observedLinks = new Set<string>()
  let departureChecksRemaining = 50
  const tombstone = async (ids: string[], signal: AbortSignal) => {
    if (ids.length === 0) return
    const requested = new Set(ids)
    let removed = requested
    if (provider.confirmDeparted) {
      const issues = await ownedIssues()
      const candidates = new Set<string>()
      for (const issue of issues)
        for (const ref of issue.externalRefs ?? [])
          if (ownsRef(ref) && requested.has(ref.externalId)) candidates.add(ref.externalId)
      const checking = [...candidates].slice(0, departureChecksRemaining)
      if (checking.length === 0) return
      departureChecksRemaining -= checking.length
      signal.throwIfAborted()
      // Share the budget across page deletions and the final full-scan sweep.
      // An unsuccessful batch leaves all its refs untouched for a later run.
      // Unchecked ids stay linked until a later full scan.
      const allowed = new Set(checking)
      const confirmed = await provider.confirmDeparted(binding, checking, {
        signal,
        credentialContext,
      })
      signal.throwIfAborted()
      removed = new Set(confirmed.filter((id) => allowed.has(id)))
    }
    tally.tombstoned += await tombstoneIssueSyncRefs(binding, [...removed], {
      signal,
      now,
      label: provider.label,
    })
  }
  /** Send local edits on linked issues this run's pull did not mention. */
  const pushUnmentioned = async (signal: AbortSignal) => {
    const stamp = now()
    const quiet = (await linked()).filter(
      ({ ref }) => ref.syncedAt !== undefined && !mentioned.has(ref.externalId)
    )
    const since = new Map<string, number>()
    for (const { issueId, ref } of quiet)
      since.set(issueId, Math.min(since.get(issueId) ?? Infinity, ref.syncedAt!))
    // One range query finds the few edited since; a quiet issue costs nothing more.
    const edited = new Set(
      (await listIssueEventsSince(since))
        .filter((event) => !isSyncActor((event.payload as { by?: Issue["createdBy"] }).by))
        .map((event) => event.issueId)
    )
    if (edited.size === 0) return
    const context = await buildFieldContext(binding)
    for (const { issueId, ref } of quiet) {
      if (!edited.has(issueId)) continue
      signal.throwIfAborted()
      const snapshot = await readSnapshot(binding, issueId, ref.externalId)
      if (!snapshot || snapshot.ref.departedAt !== undefined || snapshot.ref.syncedAt === undefined)
        continue
      const fields = lastLocalChangeAt(snapshot.events, snapshot.ref.syncedAt)
      // The remote holds a change the board refused. Sending ours unread would
      // undo it, so the edits wait for a pass that reads the item.
      if (pendingInboundOf(snapshot.ref).some((entry) => fields.has(entry.field))) continue
      const patch: RemotePatch = {}
      for (const field of fields.keys()) {
        if (!provider.pushFields.includes(field)) continue
        const value = localFieldValue(snapshot.issue, field, context)
        if (value !== undefined) addToPatch(patch, field, value)
      }
      await pushPatch(
        binding,
        provider,
        snapshot,
        patch,
        watermarkOf(snapshot, stamp),
        tally,
        credentialContext,
        signal
      )
    }
  }
  /** Read every linked pull request the pull did not, by its exact id. */
  const observeLinked = async (
    links: NonNullable<IssueSyncProvider["observeLinks"]>,
    signal: AbortSignal
  ) => {
    const issues = await getDb()
      .issues.where("externalKeys")
      .startsWith(`${links.provider}:`)
      .distinct()
      .filter((issue) => issue.projectId === binding.projectId)
      .toArray()
    // Merged is final. Unsettled checks go first: a provider that bounds its
    // check reads spends them where an answer is still awaited.
    const wanted = new Map<string, boolean>()
    for (const ref of issues.flatMap((issue) => issue.externalRefs ?? [])) {
      if (ref.provider !== links.provider || ref.departedAt !== undefined) continue
      if (ref.meta?.prState === "merged" || observedLinks.has(externalKeyOf(ref))) continue
      const settled = ref.meta?.ciState === "passing" || ref.meta?.ciState === "failing"
      wanted.set(ref.externalId, (wanted.get(ref.externalId) ?? true) && settled)
    }
    if (wanted.size === 0) return
    const ids = [...wanted].sort(([, a], [, b]) => Number(a) - Number(b)).map(([id]) => id)
    signal.throwIfAborted()
    const read = await links.read(binding, ids, { credentialContext, signal })
    await linkRemote(binding, read, tally, signal)
  }
  let fetched: PullPage = { items: [] }
  const driver: ExternalSyncDriver<RemoteIssue> = {
    // A refused remote change is never reported again by a change feed. Without
    // a way to read one item, the only honest re-read is the whole container.
    fullScanOnly:
      provider.fullScanOnly ||
      (!provider.readItems && !isSyncOffline() && (await waitingIds()).length > 0),
    itemId: (item: RemoteIssue) => item.externalId,
    fetchPage: async (input) => {
      const currentSource = await resolveIssueSyncSource(binding)
      if (currentSource && currentSource.id !== target.connectionRef)
        throw new KeptCopySourceError("source-disconnected")
      try {
        if (provider.pullPage) {
          // A full scan starts from the beginning, but the provider still needs
          // its previously committed cursor as a floor for the terminal cursor.
          const previous =
            input.cursor ?? (await getDb().externalSyncCursors.get(target.key))?.cursor
          fetched = await provider.pullPage(binding, {
            credentialContext,
            ...input,
            ...(previous !== undefined ? { cursor: previous } : {}),
          })
          tally.notModified &&= fetched.items.length === 0
          if (provider.readItems && input.mode === "incremental" && !fetched.nextPage) {
            const read = new Set([...mentioned, ...fetched.items.map((item) => item.externalId)])
            const waiting = (await waitingIds()).filter((id) => !read.has(id))
            if (waiting.length > 0) {
              const again = await provider.readItems(binding, waiting, {
                credentialContext,
                signal: input.signal,
              })
              fetched = { ...fetched, items: [...fetched.items, ...again] }
            }
          }
        } else {
          // The legacy adapter uses only the committed cursor, never ref timestamps.
          const previous = (await getDb().externalSyncCursors.get(target.key))?.cursor
          const pulled = await provider.pull(binding, {
            credentialContext,
            ...(input.mode === "incremental" && input.cursor !== undefined
              ? { since: Number(input.cursor) }
              : {}),
            ...(input.mode === "full" ? { full: true } : {}),
            signal: input.signal,
          })
          tally.notModified &&= pulled.notModified
          tally.truncated ||= pulled.truncated ?? false
          const previousTime = Number(previous ?? 0)
          const newest = pulled.items.reduce(
            (max, item) => Math.max(max, item.remoteUpdatedAt),
            Number.isFinite(previousTime) ? previousTime : 0
          )
          fetched = { ...pulled, cursor: pulled.truncated ? (previous ?? "0") : String(newest) }
        }
        return fetched
      } catch (error) {
        await recordKeptCopySourceFailure(
          issueResourceProvenance(binding.resource, binding.providerId),
          error
        )
        throw error
      }
    },
    applyPage: async ({ items, deleted }, { signal }) => {
      if (fetched.cycles?.length) {
        await upsertCycles(binding, fetched.cycles, signal)
        tally.cycles += fetched.cycles.length
      }
      const context = await buildFieldContext(binding)
      signal.throwIfAborted()
      const pending: Array<{
        snapshot: SyncSnapshot
        patch: RemotePatch
        syncedAt: number
      }> = []
      const stamp = now()
      // Batch-fetch all existing issues for this page in one multi-entry index query.
      const pageKeys = [
        ...new Set(
          items.map((remote) =>
            externalKeyOf({ provider: binding.providerId, externalId: remote.externalId })
          )
        ),
      ]
      const pageKeySet = new Set(pageKeys)
      const existingByKey = new Map<string, Issue>()
      if (pageKeys.length > 0) {
        const matched = await getDb().issues.where("externalKeys").anyOf(pageKeys).toArray()
        for (const issue of matched) {
          const inBinding =
            issue.projectId === binding.projectId && issue.issueProjectId === binding.issueProjectId
          for (const key of issue.externalKeys ?? []) {
            if (!pageKeySet.has(key)) continue
            const current = existingByKey.get(key)
            if (!current) {
              existingByKey.set(key, issue)
            } else if (
              inBinding &&
              (current.projectId !== binding.projectId ||
                current.issueProjectId !== binding.issueProjectId)
            ) {
              existingByKey.set(key, issue)
            }
          }
        }
      }
      for (const remote of items) {
        mentioned.add(remote.externalId)
        const extKey = externalKeyOf({
          provider: binding.providerId,
          externalId: remote.externalId,
        })
        let local = existingByKey.get(extKey)
        signal.throwIfAborted()
        if (!local) {
          const imported = await importRemote(binding, remote, context.cycleIdOf, stamp, signal)
          signal.throwIfAborted()
          if (imported.created) {
            existingByKey.set(extKey, imported.issue)
            tally.created += 1
            continue
          }
          // A concurrent link/import may have won the unique external key.
          // Reconcile that returned row before allowing this page to commit.
          local = imported.issue
          existingByKey.set(extKey, local)
        }
        if (
          local.projectId !== binding.projectId ||
          local.issueProjectId !== binding.issueProjectId
        )
          continue
        let oldRef = refOf(local, binding, remote.externalId)
        if (!oldRef) {
          const candidate = local.externalRefs?.find(
            (ref) => ref.provider === binding.providerId && ref.externalId === remote.externalId
          )
          if (!candidate || candidate.meta?.binding !== undefined) continue
          signal.throwIfAborted()
          if (
            !(await adoptIssueExternalRefBinding(local.id, candidate, {
              projectId: binding.projectId,
              issueProjectId: binding.issueProjectId,
              binding: binding.key,
            }))
          )
            continue
          local = (await fresh(local.id)) ?? local
          oldRef = refOf(local, binding, remote.externalId)
        }
        if (!oldRef) continue
        if (
          !(await observeIssueSyncRef(
            binding,
            local.id,
            remote.externalId,
            { remoteUpdatedAt: remote.remoteUpdatedAt },
            { signal, label: provider.label }
          ))
        )
          continue
        const snapshot = await readSnapshot(binding, local.id, remote.externalId)
        if (!snapshot) continue
        const syncedAt = watermarkOf(snapshot, stamp)
        const { patch, meta } = await reconcileItem(
          binding,
          provider,
          snapshot,
          remote,
          context,
          stamp,
          tally,
          signal
        )
        signal.throwIfAborted()
        // What was observed stands whether or not the edits below get out.
        const dropped = meta[PENDING_INBOUND_META] === undefined ? [PENDING_INBOUND_META] : []
        if (Object.keys(patch).length > 0) {
          await touchSyncRef(binding, local.id, remote.externalId, { meta }, dropped)
          pending.push({ snapshot, patch, syncedAt })
        } else
          // Nothing left to send: a failed delivery's retry generation is moot.
          await touchSyncRef(
            binding,
            local.id,
            remote.externalId,
            { syncedAt, remoteUpdatedAt: remote.remoteUpdatedAt, meta },
            [PUSH_RETRY_META, ...dropped]
          )
      }
      await tombstone(deleted, signal)
      for (const { snapshot, patch, syncedAt } of pending) {
        if (deleted.includes(snapshot.ref.externalId)) continue
        signal.throwIfAborted()
        await pushPatch(
          binding,
          provider,
          snapshot,
          patch,
          syncedAt,
          tally,
          credentialContext,
          signal
        )
      }
      if (fetched.links?.length) {
        await linkRemote(binding, fetched.links, tally, signal)
        for (const link of fetched.links)
          if (link.checksRead || link.prState !== "open") observedLinks.add(externalKeyOf(link))
      }
      signal.throwIfAborted()
    },
    ...(provider.pullPage && provider.completeFullScan
      ? {
          listKnownIds: async (signal: AbortSignal) => {
            const ids: string[] = []
            for (const issue of await ownedIssues()) {
              signal.throwIfAborted()
              for (const ref of issue.externalRefs ?? []) if (ownsRef(ref)) ids.push(ref.externalId)
            }
            return ids
          },
          tombstone: (ids: string[], { signal }: { signal: AbortSignal }) => tombstone(ids, signal),
        }
      : {}),
    // Only after a successful scan, under its exclusion and after tombstones.
    // Busy/offline/backoff/failed/cancelled runs must never issue these writes.
    // A push failure retains the terminal checkpoint and receives core backoff.
    complete: async ({ signal }) => {
      if (provider.push && provider.pushFields.length > 0) await pushUnmentioned(signal)
      if (provider.observeLinks) await observeLinked(provider.observeLinks, signal)
    },
  }
  return { target, driver, tally }
}

export async function reconcileBinding(
  binding: IssueSyncBinding,
  provider: IssueSyncProvider,
  options: ReconcileOptions = {}
): Promise<ReconcileOutcome> {
  const { target, driver, tally } = await prepareIssueSync(binding, provider, options)
  const outcome = await runExternalSync(target, driver, {
    mode: options.full ? "full" : "auto",
    now: options.now,
    signal: options.signal,
  })
  return {
    ...tally,
    status: outcome.status,
    pages: outcome.pages,
    ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
  }
}
