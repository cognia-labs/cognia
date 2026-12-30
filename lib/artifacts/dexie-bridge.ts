"use client"

/**
 * Mirrors the artifact half of `useArtifactStore` into the Dexie `artifacts` /
 * `artifactVersions` tables (ADR-0158).
 *
 * Dexie is AUTHORITATIVE here. The Zustand store keeps the working copy in
 * memory and `partialize` never writes artifacts to localStorage, so:
 *
 *   - Hydration seeds the store from Dexie for every artifact memory does not
 *     already hold. Memory still wins on a conflict — it is what the user is
 *     editing right now, which is newer than the row.
 *   - The subscription then diffs every store write against the mirror and
 *     pushes adds/updates/deletes. Versions are flattened out of the store's
 *     `Record<artifactId, ArtifactVersion[]>` into their own table so a
 *     restore on another device gets the history too.
 *
 * Two safety rules the account lifecycle forces:
 *
 *   1. **Never write to a database this mirror was not built against.** Locking
 *      an account clears the Dexie selection BEFORE it clears the store
 *      (`stores/account/account-store.ts`), so a live subscription would
 *      observe an empty store pointed at a different database and delete every
 *      row in it. The db name is captured at hydration and re-checked on every
 *      flush; a mismatch drops the write and waits for the provider to restart
 *      the bridge against the new database.
 *   2. **A failed hydration disables the mirror entirely.** Deletes are derived
 *      from "in the mirror, absent from memory". If hydration threw, memory is
 *      an unknown subset of the table, and syncing it would delete the rest.
 */

import type { Artifact, ArtifactVersion } from "@cognia/plugin-contract/types/artifact/artifact"
import { isLibraryItemKept, libraryItemKey } from "@/lib/db/files-library-types"
import {
  ARTIFACT_STORAGE_KEY,
  useArtifactStore,
  withoutArtifacts,
} from "@/stores/artifact/artifact-store"
import { activeDatabaseName, getDb } from "@/lib/db/schema"
import {
  artifactSourceTables,
  deleteArtifactSourcesInTransaction,
  installedArtifactSources,
} from "@/lib/db/document-sources"
import { DEFAULT_PROJECT_ID } from "@/lib/db/project-defaults"
import { readRemovalMarker } from "@/lib/workspace/workspace-removal"
import {
  registerArtifactTransfer,
  registerProjectBucketPurger,
  workspaceOwnsArtifact,
  type WorkspaceArtifactSelection,
} from "@/lib/project/project-bucket-purge"
import { registerPendingAccountWriteFlusher } from "@/lib/accounts/pending-write-flush"
import {
  artifactFromRow,
  artifactRowFrom,
  artifactVersionFromRow,
  artifactVersionRowFrom,
  type ArtifactRow,
  type ArtifactVersionRow,
} from "@/lib/db/artifact-types"
import { loggers } from "@cognia/logging"
import { createDiagnostic } from "@cognia/diagnostics"
import { dispatchDiagnostic } from "@/lib/diagnostics/bus"
import { measureRange } from "@/lib/perf"

/**
 * How long a burst of edits may accumulate before it reaches Dexie. An
 * artifact edit arrives per keystroke while the review pane is open; one
 * transaction per keystroke is what this batch exists to remove.
 */
export const ARTIFACT_SYNC_DEBOUNCE_MS = 500

let activeBridge: {
  dispose: () => void
  cancel: () => void
  loadVersions: (artifactId: string) => Promise<ArtifactVersion[]>
} | null = null
// A restarted bridge waits for its own database's final write. An unrelated
// account must not block behind a stalled transaction in another database.
const previousWrites = new Map<
  string,
  {
    done: Promise<void>
    pending: () => { writing: ArtifactWrite | null; queued: ArtifactSnapshot | null }
  }
>()

interface ArtifactSnapshot {
  artifacts: Record<string, Artifact>
  versions: Record<string, ArtifactVersion[]>
}

interface ArtifactWrite {
  snapshot: ArtifactSnapshot
  seenVersionIds: Set<string>
}

interface RetainedArtifactWrite {
  snapshot: ArtifactSnapshot
  deletedIds: Set<string>
  removedVersionIds: Set<string>
}

// Failed final writes stay in the existing queue across bridge restarts. Keep
// these account/database scoped and in memory: writing modern artifact content
// into plaintext localStorage would bypass the account database's encryption.
const retainedWrites = new Map<string, RetainedArtifactWrite>()
// A bridge can close before its predecessor finishes. Keep edits made while
// loading separate until the predecessor's commit or failure is known.
const hydrationEdits = new Map<string, RetainedArtifactWrite>()

function mergeHistory(
  previous: ArtifactVersion[],
  added: ArtifactVersion[],
  removed: Set<string>
): ArtifactVersion[] {
  const byId = new Map(previous.map((version) => [version.id, version]))
  for (const version of added) byId.set(version.id, version)
  return [...byId.values()].filter((v) => !removed.has(v.id)).sort((a, b) => a.version - b.version)
}

function recordHydrationEdits(key: string, previous: ArtifactSnapshot, next: ArtifactSnapshot) {
  let edits = hydrationEdits.get(key)
  for (const id of new Set([...Object.keys(previous.artifacts), ...Object.keys(next.artifacts)])) {
    const artifact = next.artifacts[id]
    const history = next.versions[id]
    if (previous.artifacts[id] === artifact && previous.versions[id] === history) continue
    if (!edits) {
      edits = {
        snapshot: { artifacts: {}, versions: {} },
        deletedIds: new Set(),
        removedVersionIds: new Set(),
      }
      hydrationEdits.set(key, edits)
    }
    const { snapshot, deletedIds, removedVersionIds } = edits
    if (!artifact) {
      deletedIds.add(id)
      delete snapshot.artifacts[id]
      delete snapshot.versions[id]
      continue
    }
    if (previous.artifacts[id] !== artifact) {
      deletedIds.delete(id)
      snapshot.artifacts[id] = artifact
    }
    if (previous.versions[id] === history) continue
    const before = new Map((previous.versions[id] ?? []).map((v) => [v.id, v]))
    const added = (history ?? []).filter((v) => before.get(v.id) !== v)
    for (const version of history ?? []) before.delete(version.id)
    for (const versionId of before.keys()) removedVersionIds.add(versionId)
    for (const version of added) removedVersionIds.delete(version.id)
    snapshot.versions[id] = mergeHistory(snapshot.versions[id] ?? [], added, removedVersionIds)
  }
}

function reconcilePendingWrites(
  selection: WorkspaceArtifactSelection | undefined,
  source: string | undefined,
  target?: string
) {
  if (!retainedWrites.size && !hydrationEdits.size && !previousWrites.size) return
  const key = JSON.stringify([activeDatabaseName(), getArtifactStorageScope()])
  const retained = retainedWrites.get(key)
  const edits = hydrationEdits.get(key)
  const draining = previousWrites.get(key)?.pending()
  const writing = draining?.writing
  for (const snapshot of [
    retained?.snapshot,
    edits?.snapshot,
    writing?.snapshot,
    draining?.queued,
  ]) {
    if (!snapshot) continue
    const selected = Object.values(snapshot.artifacts).filter((artifact) =>
      workspaceOwnsArtifact(artifact, source, selection)
    )
    if (!selected.length) continue
    // Draining snapshots share the store's immutable maps until a committed
    // workspace change reaches them, including after the bridge unsubscribes.
    snapshot.artifacts = { ...snapshot.artifacts }
    if (target === undefined) snapshot.versions = { ...snapshot.versions }
    for (const artifact of selected) {
      if (target !== undefined) {
        snapshot.artifacts[artifact.id] = { ...artifact, projectId: target }
      } else {
        if (snapshot === writing?.snapshot) {
          for (const version of snapshot.versions[artifact.id] ?? []) {
            writing.seenVersionIds.delete(version.id)
          }
        }
        delete snapshot.artifacts[artifact.id]
        delete snapshot.versions[artifact.id]
        if (snapshot === retained?.snapshot) retained.deletedIds.add(artifact.id)
        if (snapshot === edits?.snapshot) edits.deletedIds.add(artifact.id)
      }
    }
  }
}

registerArtifactTransfer("pending-writes", (selection, projectId, detached) =>
  reconcilePendingWrites(selection, detached, projectId)
)

registerProjectBucketPurger("pending-writes", (projectId, selection) =>
  reconcilePendingWrites(selection, projectId)
)

function reportStorageDiagnostic(err: unknown): void {
  try {
    dispatchDiagnostic(
      createDiagnostic("dbUnavailable", {
        source: "storage",
        message: err instanceof Error ? err.message : String(err),
      })
    )
  } catch {
    // Diagnostic reporting must never disrupt Dexie retry backoff or cleanup.
  }
}

/**
 * Lazily load persisted versions for one artifact via the `artifactId` index
 * and merge them into `useArtifactStore`. Safe no-op when no bridge is active
 * (SSR or isolated component tests).
 */
export function loadArtifactVersions(artifactId: string): Promise<ArtifactVersion[]> {
  if (!artifactId || !activeBridge) return Promise.resolve([])
  return activeBridge.loadVersions(artifactId)
}

/** Test-only: cancel subscriptions and timers as well as the active instance. */
export function __resetArtifactDexieBridgeForTesting(): void {
  activeBridge?.cancel()
  activeBridge = null
  previousWrites.clear()
  retainedWrites.clear()
  hydrationEdits.clear()
}

/** The persist bucket currently in use — the account-scoped one after sign-in. */
function getArtifactStorageScope(): string {
  const name = (
    useArtifactStore as unknown as { persist?: { getOptions?: () => { name?: string } } }
  ).persist?.getOptions?.().name
  return name ?? ARTIFACT_STORAGE_KEY
}

interface ArtifactMirrorDiff {
  removedArtifactIds: string[]
  artifactUpserts: ArtifactRow[]
  removedVersionIds: string[]
  versionUpserts: ArtifactVersionRow[]
}

async function removedWorkspaceOwners(db: ReturnType<typeof getDb>, ids: string[]) {
  const owners = new Map<string, string | null>()
  if (!ids.length) return owners
  const projects = await db.projects.bulkGet(ids)
  const missing: string[] = []
  projects.forEach((project, i) => {
    if (!project) missing.push(ids[i])
    const removal = readRemovalMarker(project)
    if (removal?.done.includes("contents"))
      owners.set(ids[i], removal.mode === "delete-data" ? null : DEFAULT_PROJECT_ID)
  })
  if (missing.length) {
    const markers = await db.syncTombstones.bulkGet(missing.map((id) => ["projects", id]))
    for (const marker of markers) {
      if (!marker) continue
      // Legacy markers lack a decision. Preserve unsaved drafts in Default.
      owners.set(marker.id, marker.projectRemovalMode === "delete-data" ? null : DEFAULT_PROJECT_ID)
    }
  }
  return owners
}

async function alignArtifactWrites(
  db: ReturnType<typeof getDb>,
  diff: ArtifactMirrorDiff,
  baseline: Record<string, Artifact>,
  snapshot: ArtifactSnapshot
) {
  const ids = new Set(diff.artifactUpserts.map((row) => row.id))
  for (const row of diff.versionUpserts) ids.add(row.artifactId)
  const changes = new Map<string, string | null>()
  if (!ids.size) return changes
  const sessionIds = new Set<string>()
  for (const id of ids) {
    const sessionId = snapshot.artifacts[id]?.sessionId
    if (sessionId) sessionIds.add(sessionId)
  }
  const sessions = sessionIds.size ? await db.sessions.bulkGet([...sessionIds]) : []
  const owners = new Map<string, string | undefined>()
  for (const session of sessions) if (session) owners.set(session.id, session.projectId)

  // An unsaved conversation can have no row yet. Only a committed deletion
  // distinguishes it from a conversation removed in another window.
  const missing = [...sessionIds].filter((id) => !owners.has(id))
  const deleted = new Set<string>()
  if (missing.length) {
    const markers = await db.syncTombstones.bulkGet(missing.map((id) => ["sessions", id]))
    for (const marker of markers) if (marker) deleted.add(marker.id)
  }
  const existing: string[] = []
  const detached: string[] = []
  for (const id of ids) {
    const sessionId = snapshot.artifacts[id]?.sessionId
    if (sessionId && !owners.has(sessionId)) detached.push(id)
    else if (baseline[id]) existing.push(id)
  }
  const present = existing.length
    ? new Set(await db.artifacts.where(":id").anyOf(existing).primaryKeys())
    : new Set<string>()
  // Files and installed apps can outlive the session. Their last workspace
  // can differ from the one this window saw before the session went away.
  const retained = new Map<string, string | undefined>()
  if (detached.length) {
    const parents = await db.artifacts.bulkGet(detached)
    for (const row of parents) {
      if (!row) continue
      present.add(row.id)
      retained.set(row.id, row.projectId)
    }
    const pending = detached.filter(
      (id) => !present.has(id) && deleted.has(snapshot.artifacts[id]?.sessionId)
    )
    if (pending.length) {
      const files = await db.libraryItems.bulkGet(
        pending.map((id) => libraryItemKey("artifact", id))
      )
      const installed = await installedArtifactSources(db, pending)
      pending.forEach((id, i) => {
        const file = files[i]
        if (file && isLibraryItemKept(file)) retained.set(id, file.projectId)
        else if (!installed.has(id)) changes.set(id, null)
      })
    }
  }

  const unresolved = new Map<string, string>()
  for (const id of ids) {
    const artifact = snapshot.artifacts[id]
    if (!artifact || changes.has(id)) continue
    if (baseline[id] && !present.has(id)) {
      changes.set(id, null)
      continue
    }
    const owner = owners.get(artifact.sessionId) ?? retained.get(id) ?? artifact.projectId
    if (!owner) continue
    if (!owners.has(artifact.sessionId) && owner !== DEFAULT_PROJECT_ID) unresolved.set(id, owner)
    if (owner !== artifact.projectId) changes.set(id, owner)
  }
  const workspaces = await removedWorkspaceOwners(db, [...new Set(unresolved.values())])
  for (const [id, projectId] of unresolved) {
    const owner = workspaces.get(projectId)
    if (owner !== undefined) changes.set(id, owner)
  }

  const align = (row: ArtifactRow | ArtifactVersionRow, id: string) => {
    const artifact = snapshot.artifacts[id]
    const owner = changes.get(id)
    if (!artifact || owner === null) return false
    row.projectId = owner ?? artifact.projectId
    return true
  }
  diff.artifactUpserts = diff.artifactUpserts.filter((row) => align(row, row.id))
  diff.versionUpserts = diff.versionUpserts.filter((row) => align(row, row.artifactId))
  return changes
}

function applyCommittedOwnership(
  changes: ReadonlyMap<string, string | null>,
  snapshot: ArtifactSnapshot,
  seenVersionIds: Set<string>,
  active: boolean
) {
  if (!changes.size) return snapshot.artifacts
  const committed = { ...snapshot.artifacts }
  const removed = new Set<string>()
  for (const [id, projectId] of changes) {
    if (projectId === null) {
      delete committed[id]
      for (const v of snapshot.versions[id] ?? []) seenVersionIds.delete(v.id)
      removed.add(id)
    } else if (committed[id]) committed[id] = { ...committed[id], projectId }
  }
  if (active)
    useArtifactStore.setState((state) => {
      for (const id of removed) {
        if (
          !state.artifacts[id] ||
          state.artifacts[id].sessionId !== snapshot.artifacts[id]?.sessionId
        )
          removed.delete(id)
      }
      const patch = removed.size
        ? withoutArtifacts(state, removed)
        : { artifacts: { ...state.artifacts } }
      for (const [id, projectId] of changes) {
        const current = state.artifacts[id]
        const saved = snapshot.artifacts[id]
        if (
          !projectId ||
          !current ||
          !saved ||
          current.sessionId !== saved.sessionId ||
          current.projectId !== saved.projectId
        )
          continue
        patch.artifacts[id] = current === saved ? committed[id] : { ...current, projectId }
      }
      return patch
    })
  return committed
}

/**
 * What changed between the mirror and the store. Pure, so the diff rules are
 * testable without an IndexedDB. `seenVersionIds` is returned rather than
 * assigned here because it only becomes the new baseline once the write lands.
 */
export function diffArtifactMirror(
  previous: Record<string, Artifact>,
  previousVersionIds: ReadonlySet<string>,
  next: Record<string, Artifact>,
  nextVersions: Record<string, ArtifactVersion[]>
): ArtifactMirrorDiff & { seenVersionIds: Set<string> } {
  const nextIds = new Set(Object.keys(next))
  const removedArtifactIds: string[] = []
  for (const id of Object.keys(previous)) {
    if (!nextIds.has(id)) removedArtifactIds.push(id)
  }

  // Object identity is the "did this change" test: every store mutation
  // replaces the artifact object, so an unchanged reference cannot hide an
  // edit. Without it a single keystroke re-put the whole corpus.
  const artifactUpserts: ArtifactRow[] = []
  for (const id of nextIds) {
    if (previous[id] === next[id]) continue
    artifactUpserts.push(artifactRowFrom(next[id]))
  }

  // Versions keep their content but follow the parent across workspace moves.
  // A flush queued before the move can commit after its transaction.
  const seenVersionIds = new Set<string>()
  const versionUpserts: ArtifactVersionRow[] = []
  for (const [artifactId, versions] of Object.entries(nextVersions)) {
    // Versions whose artifact is gone are dropped with it; keeping them would
    // resurrect history for an id that no longer resolves.
    if (!nextIds.has(artifactId)) continue
    for (const version of versions) {
      seenVersionIds.add(version.id)
      if (
        previousVersionIds.has(version.id) &&
        previous[artifactId]?.projectId === next[artifactId].projectId
      )
        continue
      versionUpserts.push(artifactVersionRowFrom(version, next[artifactId]?.projectId))
    }
  }
  const removedVersionIds: string[] = []
  for (const id of previousVersionIds) {
    if (!seenVersionIds.has(id)) removedVersionIds.push(id)
  }

  return {
    removedArtifactIds,
    artifactUpserts,
    removedVersionIds,
    versionUpserts,
    seenVersionIds,
  }
}

/**
 * Seed the store from Dexie and prime the mirror with exactly what was seeded.
 *
 * Priming matters: without it the first sync after a reload re-puts every
 * artifact it just read, which on a large library is a multi-megabyte write
 * that changes nothing. Rows already present in memory are deliberately NOT
 * primed — memory won the conflict, so the row on disk is stale and has to be
 * overwritten by the first sync.
 */
function prepareHydration(
  artifactRows: ArtifactRow[],
  deletedIds: Set<string>,
  retained?: RetainedArtifactWrite,
  edits?: RetainedArtifactWrite
) {
  const memory = useArtifactStore.getState()
  const artifacts = {
    ...memory.artifacts,
    ...retained?.snapshot.artifacts,
    ...edits?.snapshot.artifacts,
  }
  const artifactVersions = { ...memory.artifactVersions, ...retained?.snapshot.versions }
  for (const id of retained?.deletedIds ?? []) {
    if (!edits?.snapshot.artifacts[id]) deletedIds.add(id)
  }
  for (const id of edits?.deletedIds ?? []) deletedIds.add(id)
  for (const id of deletedIds) {
    delete artifacts[id]
    delete artifactVersions[id]
  }

  const artifactPatch: Record<string, Artifact> = {}
  const deletedArtifacts: Record<string, Artifact> = {}
  const primedVersionIds = new Set([
    ...(retained?.removedVersionIds ?? []),
    ...(edits?.removedVersionIds ?? []),
  ])
  for (const row of artifactRows) {
    if (deletedIds.has(row.id)) {
      // A deletion during the read wins over the database row, but the row
      // remains in the committed baseline so the first write removes it.
      deletedArtifacts[row.id] = artifactFromRow(row)
      continue
    }
    if (artifacts[row.id]) continue // memory wins
    const artifact = artifactFromRow(row)
    artifactPatch[row.id] = artifact
  }

  const changedHistories = new Set(Object.keys(edits?.snapshot.versions ?? {}))
  if (primedVersionIds.size) {
    for (const id of Object.keys(artifactVersions)) changedHistories.add(id)
  }
  for (const id of changedHistories) {
    if (!artifacts[id] && !artifactPatch[id]) continue
    const versions = edits?.snapshot.versions[id] ?? []
    for (const version of versions) primedVersionIds.delete(version.id)
    artifactVersions[id] = mergeHistory(artifactVersions[id] ?? [], versions, primedVersionIds)
  }
  return {
    artifacts: { ...artifactPatch, ...deletedArtifacts },
    versionIds: primedVersionIds,
    seed:
      retained || edits || Object.keys(artifactPatch).length
        ? { artifacts: { ...artifactPatch, ...artifacts }, artifactVersions }
        : null,
  }
}

/**
 * Start the bridge. Idempotent; the returned disposer flushes any pending
 * write and lets a later call start a fresh mirror — which is how an account
 * switch is handled (`CanvasBridgeProvider` re-runs this per account).
 */
export function startArtifactDexieBridge(): () => void {
  if (activeBridge || typeof window === "undefined") return () => {}

  const db = getDb()
  const scope = getArtifactStorageScope()
  const queueKey = JSON.stringify([db.name, scope])
  const predecessor = previousWrites.get(queueKey)?.done ?? Promise.resolve()
  let disposed = false
  let unsubscribe: () => void = () => {}
  let unregisterFlusher: () => void = () => {}
  let mirroredArtifacts: Record<string, Artifact> = {}
  let mirroredVersionIds = new Set<string>()
  let writing: ArtifactWrite | null = null
  let hydrated = false
  const deletedIds = new Set<string>()
  let retained: RetainedArtifactWrite | undefined
  let retryDelay = ARTIFACT_SYNC_DEBOUNCE_MS
  let timer: ReturnType<typeof setTimeout> | null = null
  let inFlight: Promise<void> | null = null
  let queued: ArtifactSnapshot | null = null
  let writeFailure: unknown
  let hydrationFailure: unknown
  let hydrationFailed = false
  let ready: Promise<void> | null = null
  const loadedVersionArtifactIds = new Set<string>()
  const pendingVersionLoads = new Map<string, Promise<ArtifactVersion[]>>()
  const initial = useArtifactStore.getState()
  let lastSeenArtifacts = initial.artifacts
  let lastSeenVersions = initial.artifactVersions
  let lastSeenActiveBySession = initial.activeArtifactIdBySession

  const retain = (snapshot: ArtifactSnapshot) => {
    const artifacts: ArtifactSnapshot["artifacts"] = {}
    const versions: ArtifactSnapshot["versions"] = {}
    const removedVersionIds = new Set(mirroredVersionIds)
    for (const [id, artifact] of Object.entries(snapshot.artifacts)) {
      const history = snapshot.versions[id] ?? []
      for (const version of history) removedVersionIds.delete(version.id)
      if (mirroredArtifacts[id] === artifact && history.every((v) => mirroredVersionIds.has(v.id)))
        continue
      artifacts[id] = artifact
      versions[id] = history
    }
    retained = {
      snapshot: { artifacts, versions },
      removedVersionIds,
      deletedIds: new Set([
        ...[...deletedIds].filter((id) => !snapshot.artifacts[id]),
        ...Object.keys(mirroredArtifacts).filter((id) => !snapshot.artifacts[id]),
      ]),
    }
    retainedWrites.set(queueKey, retained)
  }

  const ownsCurrentScope = () =>
    activeDatabaseName() === db.name && getArtifactStorageScope() === scope
  const canApply = () => !disposed && activeBridge === bridge && ownsCurrentScope()
  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }
  const schedule = (delay: number) => {
    clearTimer()
    timer = setTimeout(flush, delay)
  }

  // There is only one writer per bridge. Diff computation and both mirror
  // updates belong to the same queue, so a later deletion sees an earlier add
  // only AFTER that add committed. Edits during a write replace the pending
  // snapshot instead of adding one transaction per keystroke.
  const drain = (): Promise<void> => {
    if (inFlight) return inFlight
    const write: Promise<void> = Promise.resolve()
      .then(async () => {
        while (queued) {
          if (!ownsCurrentScope()) {
            retain(queued)
            queued = null
            return
          }
          clearTimer()
          const snapshot = queued
          queued = null
          const diff = diffArtifactMirror(
            mirroredArtifacts,
            mirroredVersionIds,
            snapshot.artifacts,
            snapshot.versions
          )
          writing = { snapshot, seenVersionIds: diff.seenVersionIds }
          let changes: Map<string, string | null> | undefined
          const flushStartMs = typeof performance !== "undefined" ? performance.now() : 0
          try {
            if (
              diff.removedArtifactIds.length ||
              diff.artifactUpserts.length ||
              diff.removedVersionIds.length ||
              diff.versionUpserts.length
            ) {
              await db.transaction(
                "rw",
                [
                  db.projects,
                  db.sessions,
                  ...artifactSourceTables(db, "purge"),
                  db.syncTombstones,
                  db.libraryItems,
                ],
                async () => {
                  changes = await alignArtifactWrites(db, diff, mirroredArtifacts, snapshot)
                  await deleteArtifactSourcesInTransaction(db, diff.removedArtifactIds)
                  if (diff.artifactUpserts.length) await db.artifacts.bulkPut(diff.artifactUpserts)
                  if (diff.removedVersionIds.length)
                    await db.artifactVersions.bulkDelete(diff.removedVersionIds)
                  if (diff.versionUpserts.length)
                    await db.artifactVersions.bulkPut(diff.versionUpserts)
                }
              )
              if (typeof performance !== "undefined") {
                measureRange("artifact:dexie-flush", flushStartMs, performance.now())
              }
            }
          } catch (err) {
            // Keep the newest snapshot and the last COMMITTED baseline. Retrying
            // needs no further user edit, and backoff avoids a quota-error loop.
            queued ??= snapshot
            writeFailure = err
            retain(queued)
            loggers.store.warn("artifact dexie-bridge sync failed", { err: String(err) })
            reportStorageDiagnostic(err)
            if (canApply()) {
              schedule(retryDelay)
              retryDelay = Math.min(retryDelay * 2, 30_000)
            }
            return
          } finally {
            writing = null
          }
          mirroredArtifacts = changes
            ? applyCommittedOwnership(changes, snapshot, diff.seenVersionIds, canApply())
            : snapshot.artifacts
          mirroredVersionIds = diff.seenVersionIds
          writeFailure = undefined
          retryDelay = ARTIFACT_SYNC_DEBOUNCE_MS
          if (!queued && retainedWrites.get(queueKey) === retained) retainedWrites.delete(queueKey)
        }
      })
      .finally(() => {
        inFlight = null
        if (previousWrites.get(queueKey)?.done === write) previousWrites.delete(queueKey)
      })
    inFlight = write
    previousWrites.set(queueKey, { done: write, pending: () => ({ writing, queued }) })
    return write
  }

  function flush() {
    clearTimer()
    if (queued) void drain()
  }

  const dispose = (flushPending: boolean) => {
    if (disposed) return
    disposed = true
    unsubscribe()
    unregisterFlusher()
    clearTimer()
    window.removeEventListener("pagehide", flush)
    if (flushPending) flush()
    else queued = null
    if (activeBridge === bridge) activeBridge = null
  }
  const loadVersions = (artifactId: string): Promise<ArtifactVersion[]> => {
    if (!artifactId || !canApply()) return Promise.resolve([])
    const inflight = pendingVersionLoads.get(artifactId)
    if (inflight) return inflight
    const run = (async (): Promise<ArtifactVersion[]> => {
      await hydrate()
      if (!canApply() || !hydrated) return []
      if (loadedVersionArtifactIds.has(artifactId)) {
        return useArtifactStore.getState().artifactVersions[artifactId] ?? []
      }
      const knownBeforeRead = mirroredVersionIds
      const localBeforeRead = lastSeenVersions[artifactId] ?? []
      const rows = await db.artifactVersions.where("artifactId").equals(artifactId).toArray()
      if (!canApply()) return []
      const stateNow = useArtifactStore.getState()
      if (!stateNow.artifacts[artifactId]) return []
      loadedVersionArtifactIds.add(artifactId)
      const current = stateNow.artifactVersions[artifactId] ?? []

      // Only unseen history can extend memory. A known version missing from
      // the latest snapshot was pruned, including while the read was pending.
      const byId = new Map<string, ArtifactVersion>()
      for (const row of rows) {
        if (!knownBeforeRead.has(row.id) && !mirroredVersionIds.has(row.id)) {
          byId.set(row.id, artifactVersionFromRow(row))
        }
      }
      for (const version of localBeforeRead) byId.delete(version.id)
      if (!byId.size) return current

      // Disk reads advance both committed and in-flight baselines. A queued
      // edit or a retry must see the same history, never infer a deletion.
      for (const id of byId.keys()) {
        mirroredVersionIds.add(id)
        writing?.seenVersionIds.add(id)
      }
      for (const version of current) byId.set(version.id, version)
      const merged = [...byId.values()].sort((a, b) => a.version - b.version)
      const nextVersions = { ...stateNow.artifactVersions, [artifactId]: merged }
      lastSeenVersions = nextVersions
      if (queued || inFlight) queued = { artifacts: stateNow.artifacts, versions: nextVersions }
      useArtifactStore.setState(() => ({ artifactVersions: nextVersions }))
      return merged
    })().finally(() => {
      pendingVersionLoads.delete(artifactId)
    })
    pendingVersionLoads.set(artifactId, run)
    return run
  }

  const loadActiveArtifactVersions = (activeMap?: Record<string, string | null>) => {
    if (!activeMap) return
    const artifacts = useArtifactStore.getState().artifacts
    for (const id of Object.values(activeMap)) {
      if (id && artifacts[id] && !loadedVersionArtifactIds.has(id)) {
        void loadVersions(id)
      }
    }
  }

  const bridge = {
    dispose: () => dispose(true),
    cancel: () => dispose(false),
    loadVersions,
  }
  activeBridge = bridge

  // Subscribe before the database read so a user's delete cannot be mistaken
  // for an artifact that simply has not loaded yet.
  unsubscribe = useArtifactStore.subscribe((state) => {
    if (!canApply()) return
    if (state.activeArtifactIdBySession !== lastSeenActiveBySession) {
      lastSeenActiveBySession = state.activeArtifactIdBySession
      if (hydrated) loadActiveArtifactVersions(state.activeArtifactIdBySession)
    }
    if (state.artifacts === lastSeenArtifacts && state.artifactVersions === lastSeenVersions) return
    if (!hydrated) {
      recordHydrationEdits(
        queueKey,
        { artifacts: lastSeenArtifacts, versions: lastSeenVersions },
        { artifacts: state.artifacts, versions: state.artifactVersions }
      )
    }
    for (const id of Object.keys(lastSeenArtifacts)) {
      if (!state.artifacts[id]) loadedVersionArtifactIds.delete(id)
    }
    lastSeenArtifacts = state.artifacts
    lastSeenVersions = state.artifactVersions
    if (!hydrated) {
      void hydrate()
      return
    }
    queued = { artifacts: state.artifacts, versions: state.artifactVersions }
    schedule(ARTIFACT_SYNC_DEBOUNCE_MS)
  })

  function hydrate(): Promise<void> {
    if (ready) return ready
    if (hydrated || hydrationFailed || !canApply()) return Promise.resolve()
    ready = predecessor
      .then(async () => {
        if (!canApply()) return
        const hydrateStartMs = typeof performance !== "undefined" ? performance.now() : 0
        const rows = await db.artifacts.toArray()
        if (!canApply()) return
        retained = retainedWrites.get(queueKey)
        const mirror = prepareHydration(rows, deletedIds, retained, hydrationEdits.get(queueKey))
        const { seed } = mirror
        if (seed) {
          lastSeenArtifacts = seed.artifacts
          lastSeenVersions = seed.artifactVersions
          useArtifactStore.setState(() => seed)
          if (!canApply()) return
        }
        hydrationEdits.delete(queueKey)
        if (typeof performance !== "undefined") {
          measureRange("artifact:dexie-hydrate", hydrateStartMs, performance.now())
        }
        mirroredArtifacts = mirror.artifacts
        mirroredVersionIds = mirror.versionIds
        hydrated = true
        const initial = useArtifactStore.getState()
        window.addEventListener("pagehide", flush)
        queued = { artifacts: initial.artifacts, versions: initial.artifactVersions }
        flush()
        loadActiveArtifactVersions(initial.activeArtifactIdBySession)
      })
      .catch((err) => {
        hydrationFailure = err
        hydrationFailed = true
        // Keep tracking edits for this Host, without writing against an incomplete baseline.
        loggers.store.warn("artifact dexie-bridge hydration failed; mirror disabled", {
          err: String(err),
        })
        reportStorageDiagnostic(err)
      })
      .finally(() => {
        // A scope mismatch can be temporary when a failed switch rolls back.
        // Only a failed read disables hydration; the original scope may retry.
        ready = null
      })
    return ready
  }
  void hydrate()

  unregisterFlusher = registerPendingAccountWriteFlusher(async (signal) => {
    const retainOnTimeout = () => {
      clearTimer()
      // A timeout ends this flush's budget, not the bridge's lifetime. The
      // existing writer stays serialized and every later write rechecks scope.
      if (queued || inFlight) {
        retain({ artifacts: lastSeenArtifacts, versions: lastSeenVersions })
      }
    }
    signal.addEventListener("abort", retainOnTimeout, { once: true })
    try {
      // Hydration supplies the committed baseline, including deletes. Do not
      // flush an unknown subset while its read is still pending.
      await hydrate()
      if (signal.aborted) return
      if (!hydrated || !ownsCurrentScope()) {
        throw hydrationFailure ?? new Error("Artifact database scope changed before flush.")
      }
      clearTimer()
      await drain()
      if (queued) throw writeFailure ?? new Error("Artifact writes remain pending.")
    } finally {
      signal.removeEventListener("abort", retainOnTimeout)
    }
  })

  return bridge.dispose
}
