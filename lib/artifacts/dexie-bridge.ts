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
import { ARTIFACT_STORAGE_KEY, useArtifactStore } from "@/stores/artifact/artifact-store"
import { getDb } from "@/lib/db/schema"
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
const previousWrites = new Map<string, Promise<void>>()

interface ArtifactSnapshot {
  artifacts: Record<string, Artifact>
  versions: Record<string, ArtifactVersion[]>
}

interface RetainedArtifactWrite {
  snapshot: ArtifactSnapshot
  deletedIds: Set<string>
}

// Failed final writes stay in the existing queue across bridge restarts. Keep
// these account/database scoped and in memory: writing modern artifact content
// into plaintext localStorage would bypass the account database's encryption.
const retainedWrites = new Map<string, RetainedArtifactWrite>()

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

  // A version is immutable once written, so an id already mirrored needs no
  // rewrite — only the ones we have never seen, and the ones that disappeared
  // (version pruning, or the parent artifact being deleted).
  const seenVersionIds = new Set<string>()
  const versionUpserts: ArtifactVersionRow[] = []
  for (const [artifactId, versions] of Object.entries(nextVersions)) {
    // Versions whose artifact is gone are dropped with it; keeping them would
    // resurrect history for an id that no longer resolves.
    if (!nextIds.has(artifactId)) continue
    for (const version of versions) {
      seenVersionIds.add(version.id)
      if (previousVersionIds.has(version.id)) continue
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
async function hydrateFromDexie(
  db: ReturnType<typeof getDb>,
  canApply: () => boolean,
  deletedIds: Set<string>,
  changedIds: Set<string>,
  retained?: RetainedArtifactWrite
): Promise<{ artifacts: Record<string, Artifact>; versionIds: Set<string> } | null> {
  // Versions are loaded lazily per artifact via `loadArtifactVersions` instead
  // of bulk-hydrating the entire `artifactVersions` table on boot.
  const artifactRows = await db.artifacts.toArray()
  if (!canApply()) return null

  // A final write a previous bridge could not commit. Restoring it BEFORE the
  // Dexie read is compared against memory means it takes the same "memory
  // wins" path as the live store, and the initial sync then carries it into
  // Dexie.
  if (retained) {
    useArtifactStore.setState((state) => {
      const artifacts = { ...state.artifacts }
      const artifactVersions = { ...state.artifactVersions }
      for (const [id, artifact] of Object.entries(retained.snapshot.artifacts)) {
        if (changedIds.has(id)) continue
        artifacts[id] = artifact
        artifactVersions[id] = retained.snapshot.versions[id] ?? []
      }
      for (const id of retained.deletedIds) {
        if (!changedIds.has(id)) deletedIds.add(id)
      }
      for (const id of deletedIds) {
        delete artifacts[id]
        delete artifactVersions[id]
      }
      return { artifacts, artifactVersions }
    })
  }

  const memory = useArtifactStore.getState()
  const memoryArtifacts = memory.artifacts

  const artifactPatch: Record<string, Artifact> = {}
  const deletedArtifacts: Record<string, Artifact> = {}
  const primedVersionIds = new Set<string>()
  for (const row of artifactRows) {
    if (deletedIds.has(row.id)) {
      // A deletion during the read wins over the database row, but the row
      // remains in the committed baseline so the first write removes it.
      deletedArtifacts[row.id] = artifactFromRow(row)
      continue
    }
    if (memoryArtifacts[row.id]) continue // memory wins
    const artifact = artifactFromRow(row)
    artifactPatch[row.id] = artifact
  }

  if (Object.keys(artifactPatch).length > 0) {
    useArtifactStore.setState((state) => ({
      artifacts: { ...artifactPatch, ...state.artifacts },
    }))
  }

  return { artifacts: { ...artifactPatch, ...deletedArtifacts }, versionIds: primedVersionIds }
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
  const predecessor = previousWrites.get(queueKey) ?? Promise.resolve()
  let disposed = false
  let unsubscribe: () => void = () => {}
  let unregisterFlusher: () => void = () => {}
  let mirroredArtifacts: Record<string, Artifact> = {}
  let mirroredVersionIds = new Set<string>()
  let hydrated = false
  const deletedIds = new Set<string>()
  const changedIds = new Set<string>()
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
    retained = {
      snapshot,
      deletedIds: new Set([
        ...[...deletedIds].filter((id) => !snapshot.artifacts[id]),
        ...Object.keys(mirroredArtifacts).filter((id) => !snapshot.artifacts[id]),
      ]),
    }
    retainedWrites.set(queueKey, retained)
  }

  const ownsCurrentScope = () => {
    try {
      return getDb().name === db.name && getArtifactStorageScope() === scope
    } catch {
      // An account can be locked between scheduling a write and starting it.
      return false
    }
  }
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
                [db.artifacts, db.artifactVersions, db.artifactPublications],
                async () => {
                  for (const id of diff.removedArtifactIds) {
                    await db.artifactVersions.where("artifactId").equals(id).delete()
                    // A source's publications go with it (ADR-0261 §1). The
                    // store never removes an installed source, so no app is
                    // left without the publication it runs.
                    await db.artifactPublications.where("artifactId").equals(id).delete()
                    await db.artifacts.delete(id)
                  }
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
          }
          mirroredArtifacts = snapshot.artifacts
          mirroredVersionIds = diff.seenVersionIds
          writeFailure = undefined
          retryDelay = ARTIFACT_SYNC_DEBOUNCE_MS
          if (!queued && retainedWrites.get(queueKey) === retained) retainedWrites.delete(queueKey)
        }
      })
      .finally(() => {
        inFlight = null
        if (previousWrites.get(queueKey) === write) previousWrites.delete(queueKey)
      })
    inFlight = write
    previousWrites.set(queueKey, write)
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
    if (flushPending && !hydrated && changedIds.size) {
      retain({ artifacts: lastSeenArtifacts, versions: lastSeenVersions })
    }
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
      const rows = await db.artifactVersions.where("artifactId").equals(artifactId).toArray()
      if (!canApply()) return []
      const diskVersions = rows.map(artifactVersionFromRow).sort((a, b) => a.version - b.version)
      loadedVersionArtifactIds.add(artifactId)
      for (const v of diskVersions) mirroredVersionIds.add(v.id)
      let merged: ArtifactVersion[] = diskVersions
      const stateNow = useArtifactStore.getState()
      if (stateNow.artifacts[artifactId] && diskVersions.length > 0) {
        const byId = new Map<string, ArtifactVersion>()
        for (const v of diskVersions) byId.set(v.id, v)
        for (const v of stateNow.artifactVersions[artifactId] ?? []) byId.set(v.id, v)
        merged = [...byId.values()].sort((a, b) => a.version - b.version)
        useArtifactStore.setState((state) => {
          if (!state.artifacts[artifactId]) return state
          const nextVersions = { ...state.artifactVersions, [artifactId]: merged }
          if (state.artifactVersions === lastSeenVersions) {
            lastSeenVersions = nextVersions
          }
          return { ...state, artifactVersions: nextVersions }
        })
      }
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
      const ids = new Set([...Object.keys(lastSeenArtifacts), ...Object.keys(state.artifacts)])
      for (const id of ids) {
        if (
          lastSeenArtifacts[id] === state.artifacts[id] &&
          lastSeenVersions[id] === state.artifactVersions[id]
        )
          continue
        changedIds.add(id)
        if (state.artifacts[id]) deletedIds.delete(id)
        else deletedIds.add(id)
      }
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
        retained = retainedWrites.get(queueKey)
        const mirror = await hydrateFromDexie(db, canApply, deletedIds, changedIds, retained)
        if (!mirror || !canApply()) return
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
        unsubscribe()
        // An incomplete hydration must never turn an unknown subset into deletes.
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
      if (queued || inFlight || (!hydrated && changedIds.size)) {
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
        if (changedIds.size) retain({ artifacts: lastSeenArtifacts, versions: lastSeenVersions })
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
