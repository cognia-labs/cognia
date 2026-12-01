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
 */

import { useEffect, useMemo, useState } from "react"
import { loggers } from "@cognia/logging"

import { hasWorkspaceFsBackend } from "@/lib/files/workspace-backend"
import {
  installTaskWorkspaceEventListener,
  listTaskResources,
  listTaskWorkspaces,
} from "@/lib/task-workspace/client"
import type { ResourceChange } from "@/lib/task-workspace/types"
import { useTaskWorkspaceStore } from "@/stores/task-workspace-store"

export interface SessionChangeTotals {
  files: number
  insertions: number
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
  /** Latest list, or the store's cached one while a refresh is in flight. */
  resources: ResourceChange[] | undefined
  /** True once a task workspace is known to track this session. */
  tracked: boolean
  /** No response yet for the current request and nothing cached. */
  loading: boolean
  /** A successful response arrived for the current request. */
  settled: boolean
  /** The last listing or the event subscription failed. */
  failed: boolean
  totals: SessionChangeTotals
  retry: () => void
}

/** Sum line counts; any unknown count makes the line totals unknown. */
export function summarizeResourceChanges(
  resources: readonly ResourceChange[] | undefined
): SessionChangeTotals {
  let insertions = 0
  let deletions = 0
  let linesKnown = true
  for (const resource of resources ?? []) {
    if (resource.insertions === null || resource.deletions === null) linesKnown = false
    insertions += resource.insertions ?? 0
    deletions += resource.deletions ?? 0
  }
  return { files: resources?.length ?? 0, insertions, deletions, linesKnown }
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
  resources: ResourceChange[]
  tracked: boolean
}

// Share in-flight fetches across concurrent callers (`SessionContextWorkbench`,
// `SessionSummaryCard`, `DockNewTabPage`, `SessionResultsSection`) for the same
// session/revision so one workspace event does not trigger N parallel IPC storms.
const inFlightResourceFetches = new Map<string, Promise<SessionResourceFetchResult>>()

function fetchSessionResourcesShared(
  fetchKey: string,
  sessionId: string,
  taskId: string | undefined
): Promise<SessionResourceFetchResult> {
  const existing = inFlightResourceFetches.get(fetchKey)
  if (existing) return existing

  const promise = listTaskWorkspaces(sessionId)
    .then(async (workspaces) => {
      const ids = new Set(
        workspaces
          .filter((workspace) => workspace.sessionId === sessionId)
          .map((workspace) => workspace.taskId)
      )
      if (taskId) ids.add(taskId)
      const batches = await Promise.all([...ids].map((id) => listTaskResources(id)))
      return { resources: batches.flat(), tracked: ids.size > 0 }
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
  const cached = useTaskWorkspaceStore((state) =>
    active ? state.resourcesByTask[active.taskId] : undefined
  )
  const provisional = useTaskWorkspaceStore((state) =>
    active ? state.provisionalByRun[active.runId] : undefined
  )
  const taskId = active?.taskId
  const requestKey = active
    ? `${sessionId}:${active.taskId}:${active.runId}:${active.state}:${provisional?.revision ?? 0}`
    : (sessionId ?? "")
  const [loaded, setLoaded] = useState<{
    key: string
    resources?: ResourceChange[]
    failed?: boolean
    tracked?: boolean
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
    void fetchSessionResourcesShared(fetchKey, sessionId, taskId).then(
      ({ resources, tracked }) => {
        if (!cancelled) setLoaded({ key: requestKey, resources, tracked })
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
  }, [sessionId, taskId, requestKey, retryCount, available])

  const current = loaded?.key === requestKey ? loaded : null
  const resources = current?.resources ?? cached
  const totals = useMemo(() => summarizeResourceChanges(resources), [resources])

  return {
    available,
    resources,
    tracked: Boolean(active) || Boolean(current?.tracked),
    loading: available && !current && !resources,
    settled: Boolean(current && !current.failed),
    failed: Boolean(current?.failed) || listenerFailed,
    totals,
    retry: () => setRetryCount((value) => value + 1),
  }
}
