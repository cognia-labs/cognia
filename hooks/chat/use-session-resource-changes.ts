"use client"

/**
 * The files a conversation's task workspaces changed, with line totals.
 *
 * Extracted from `SessionResultsSection` so the dock's results section, the
 * session summary card and the dock's changes badge read one loader instead
 * of each opening their own workspace subscription. The behaviour is the one
 * that section always had: subscribe to workspace events first, then list
 * every task workspace bound to the session (plus the active run's), and
 * re-list whenever the active run moves or publishes a new provisional
 * revision. A response for a superseded request is discarded.
 *
 * One workspace failing to list does not hide the others: the changes that did
 * load are kept and the failure is reported beside them (`unreadWorkspaces`),
 * so a surface can say "showing what loaded" instead of going blank.
 */

import { useEffect, useMemo, useState } from "react"
import { loggers } from "@cognia/logging"

import { hasWorkspaceFsBackend } from "@/lib/files/workspace-backend"
import {
  installTaskWorkspaceEventListener,
  listTaskResources,
  listTaskWorkspaces,
} from "@/lib/task-workspace/client"
import type { ResourceChange, TaskWorkspaceOrigin } from "@/lib/task-workspace/types"
import { useTaskWorkspaceStore } from "@/stores/task-workspace-store"

/**
 * A recorded change, tagged with the task workspace it was read from: its id,
 * the repository root that workspace tracks, and the Host it runs on when that
 * is known. Root and run together name the one review that shows this change,
 * which a path alone cannot when two workspaces changed files of one name.
 * (`origin`, from `ResourceChange`, is who made the change, not where.)
 */
export interface SessionResourceChange extends ResourceChange {
  taskId: string
  workspaceRoot: string
  workspaceOrigin?: TaskWorkspaceOrigin
}

/** The task workspace a change was read from. */
interface ResourceSource {
  taskId: string
  workspaceRoot: string
  origin?: TaskWorkspaceOrigin
}

export interface SessionChangeTotals {
  /**
   * Distinct files: one per path per task workspace, however many runs changed
   * it. Each task workspace has its own root, so the same relative path in two
   * workspaces is two files.
   */
  files: number
  /**
   * The change records behind `files`: one per run that changed a file. Larger
   * than `files` once a later run touches a file an earlier run already did.
   */
  changes: number
  /** Lines added, summed over every change record (not the net diff). */
  insertions: number
  /** Lines removed, summed over every change record. */
  deletions: number
  /**
   * False when at least one changed file reported no line counts (binary files,
   * captures that recorded only a hash). The totals then undercount, so a
   * surface shows the file count alone rather than a precise-looking lie.
   */
  linesKnown: boolean
}

export interface SessionResourceChanges {
  /** False on hosts with no workspace filesystem backend (the web shell). */
  available: boolean
  /**
   * Latest list, or the store's cached one while a refresh is in flight. When
   * some workspaces failed to list this holds the ones that did.
   */
  resources: SessionResourceChange[] | undefined
  /** True once a task workspace is known to track this session. */
  tracked: boolean
  /** No response yet for the current request and nothing cached. */
  loading: boolean
  /** A successful response arrived for the current request. */
  settled: boolean
  /** The last listing (wholly or in part) or the event subscription failed. */
  failed: boolean
  /**
   * How many of the session's task workspaces could not be listed on the last
   * response while the others were. `resources` then holds only what loaded.
   */
  unreadWorkspaces: number
  totals: SessionChangeTotals
  retry: () => void
}

/**
 * Count distinct files and the change records behind them, and sum line
 * counts; any unknown count makes the line totals unknown.
 */
export function summarizeResourceChanges(
  resources: readonly SessionResourceChange[] | undefined
): SessionChangeTotals {
  let insertions = 0
  let deletions = 0
  let linesKnown = true
  const files = new Set<string>()
  for (const resource of resources ?? []) {
    files.add(`${resource.taskId}\u0000${resource.path}`)
    if (resource.insertions === null || resource.deletions === null) linesKnown = false
    insertions += resource.insertions ?? 0
    deletions += resource.deletions ?? 0
  }
  return {
    files: files.size,
    changes: resources?.length ?? 0,
    insertions,
    deletions,
    linesKnown,
  }
}

function tagWithSource(
  source: ResourceSource,
  resources: readonly ResourceChange[]
): SessionResourceChange[] {
  return resources.map((resource) => ({
    ...resource,
    taskId: source.taskId,
    workspaceRoot: source.workspaceRoot,
    ...(source.origin ? { workspaceOrigin: source.origin } : {}),
  }))
}

/**
 * A number per cached row list. The store writes a new list each time a run
 * settles (`reconcileRun`, `completeRun`), and a settle that publishes no new
 * revision changes nothing else a request is keyed on, so without this the
 * overview kept the listing it had before the settle.
 */
const rowListVersions = new WeakMap<readonly ResourceChange[], number>()
let nextRowListVersion = 1

function rowListVersion(rows: readonly ResourceChange[] | undefined): number {
  if (!rows) return 0
  let version = rowListVersions.get(rows)
  if (version === undefined) {
    version = nextRowListVersion++
    rowListVersions.set(rows, version)
  }
  return version
}

let sharedListenerRefs = 0
let sharedListenerPromise: Promise<() => void> | null = null

function acquireSharedListener(): Promise<() => void> {
  sharedListenerRefs += 1
  if (!sharedListenerPromise) {
    sharedListenerPromise = installTaskWorkspaceEventListener().catch((error) => {
      sharedListenerPromise = null
      throw error
    })
  }
  const active = sharedListenerPromise
  let released = false
  return active.then(
    (unlisten) => () => {
      if (released) return
      released = true
      sharedListenerRefs = Math.max(0, sharedListenerRefs - 1)
      if (sharedListenerRefs === 0) {
        if (sharedListenerPromise === active) sharedListenerPromise = null
        unlisten()
      }
    },
    (error) => {
      if (!released) {
        released = true
        sharedListenerRefs = Math.max(0, sharedListenerRefs - 1)
      }
      throw error
    }
  )
}

interface SessionResourceFetchResult {
  resources: SessionResourceChange[]
  tracked: boolean
  /** Task workspaces whose listing failed; the rest are in `resources`. */
  unreadWorkspaces: number
}

// Share in-flight fetches across concurrent callers (`SessionContextWorkbench`,
// `SessionSummaryCard`, `DockNewTabPage`, `SessionResultsSection`) for the same
// session/revision so one workspace event does not trigger N parallel IPC storms.
const inFlightResourceFetches = new Map<string, Promise<SessionResourceFetchResult>>()

function fetchSessionResourcesShared(
  fetchKey: string,
  sessionId: string,
  active: ResourceSource | undefined
): Promise<SessionResourceFetchResult> {
  const existing = inFlightResourceFetches.get(fetchKey)
  if (existing) return existing

  const promise = listTaskWorkspaces(sessionId)
    .then(async (workspaces) => {
      const sources = new Map<string, ResourceSource>()
      for (const workspace of workspaces) {
        if (workspace.sessionId !== sessionId) continue
        sources.set(workspace.taskId, {
          taskId: workspace.taskId,
          workspaceRoot: workspace.workspaceRoot,
        })
      }
      // The active run knows which Host it runs on; the listing does not.
      if (active) sources.set(active.taskId, active)
      // Settled, not `Promise.all`: one unreadable workspace must not take the
      // changes every other workspace returned down with it.
      const batches = await Promise.allSettled(
        [...sources.values()].map(async (source) =>
          tagWithSource(source, await listTaskResources(source.taskId))
        )
      )
      const resources: SessionResourceChange[] = []
      let unreadWorkspaces = 0
      for (const batch of batches) {
        if (batch.status === "fulfilled") resources.push(...batch.value)
        else {
          unreadWorkspaces += 1
          loggers.chat.warn("task-workspace.resource-list.partial", {
            sessionId,
            error: batch.reason instanceof Error ? batch.reason.message : String(batch.reason),
          })
        }
      }
      if (unreadWorkspaces > 0 && unreadWorkspaces === batches.length) {
        // Nothing listed at all: the same failure as the workspace list itself.
        throw batches.find((batch) => batch.status === "rejected")?.reason
      }
      return { resources, tracked: sources.size > 0, unreadWorkspaces }
    })
    .finally(() => {
      if (inFlightResourceFetches.get(fetchKey) === promise) {
        inFlightResourceFetches.delete(fetchKey)
      }
    })

  inFlightResourceFetches.set(fetchKey, promise)
  return promise
}

/**
 * `sessionId` is null on a surface with no conversation (an empty dock): the
 * hook then lists nothing and reports no changes.
 */
export function useSessionResourceChanges(sessionId: string | null): SessionResourceChanges {
  const available = hasWorkspaceFsBackend() && sessionId !== null
  const active = useTaskWorkspaceStore((state) =>
    sessionId ? state.activeBySession[sessionId] : undefined
  )
  const cachedRows = useTaskWorkspaceStore((state) =>
    active ? state.resourcesByTask[active.taskId] : undefined
  )
  // Keyed on what a source is made of, not on the run record's identity: the
  // store replaces that record on every trace bind and state change.
  const activeTaskId = active?.taskId
  const activeRoot = active?.workspaceRoot
  const activeOrigin = active?.origin ? JSON.stringify(active.origin) : null
  const source = useMemo<ResourceSource | undefined>(
    () =>
      activeTaskId && activeRoot !== undefined
        ? {
            taskId: activeTaskId,
            workspaceRoot: activeRoot,
            ...(activeOrigin ? { origin: JSON.parse(activeOrigin) as TaskWorkspaceOrigin } : {}),
          }
        : undefined,
    [activeTaskId, activeRoot, activeOrigin]
  )
  const cached = useMemo(
    () => (cachedRows && source ? tagWithSource(source, cachedRows) : undefined),
    [cachedRows, source]
  )
  const provisional = useTaskWorkspaceStore((state) =>
    active ? state.provisionalByRun[active.runId] : undefined
  )
  const requestKey = active
    ? `${sessionId}:${active.taskId}:${active.runId}:${active.state}:${provisional?.revision ?? 0}:${rowListVersion(cachedRows)}`
    : (sessionId ?? "")
  const [loaded, setLoaded] = useState<{
    key: string
    resources?: SessionResourceChange[]
    failed?: boolean
    tracked?: boolean
    unreadWorkspaces?: number
  } | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [listenerFailed, setListenerFailed] = useState(false)

  useEffect(() => {
    if (!available) return
    let disposed = false
    let unlisten: (() => void) | undefined
    void acquireSharedListener().then(
      (stop) => {
        if (disposed) stop()
        else {
          unlisten = stop
          setListenerFailed(false)
        }
      },
      (error) => {
        loggers.chat.warn("task-workspace.resource-listener.failed", {
          error: error instanceof Error ? error.message : String(error),
        })
        if (!disposed) setListenerFailed(true)
      }
    )
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [retryCount, available])

  useEffect(() => {
    if (!available || !sessionId) return
    let cancelled = false
    const fetchKey = `${requestKey}#${retryCount}`
    void fetchSessionResourcesShared(fetchKey, sessionId, source).then(
      ({ resources, tracked, unreadWorkspaces }) => {
        if (!cancelled) setLoaded({ key: requestKey, resources, tracked, unreadWorkspaces })
      },
      (error) => {
        loggers.chat.warn("task-workspace.resource-list.failed", {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        })
        if (!cancelled) setLoaded({ key: requestKey, failed: true })
      }
    )
    return () => {
      cancelled = true
    }
  }, [sessionId, source, requestKey, retryCount, available])

  const current = loaded?.key === requestKey ? loaded : null
  const resources = current?.resources ?? cached
  const totals = useMemo(() => summarizeResourceChanges(resources), [resources])

  return {
    available,
    resources,
    tracked: Boolean(active) || Boolean(current?.tracked),
    loading: available && !current && !resources,
    settled: Boolean(current && !current.failed),
    failed: Boolean(current?.failed) || Boolean(current?.unreadWorkspaces) || listenerFailed,
    unreadWorkspaces: current?.unreadWorkspaces ?? 0,
    totals,
    retry: () => setRetryCount((value) => value + 1),
  }
}
