"use client"

/**
 * A workspace's environments and their last setups, kept up to date: a save in
 * another window, or one made on the Host this window works with, shows here too.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import Dexie from "dexie"

import { lastEnvironmentRuns, storedWorkspaceEnvironments } from "@/lib/db/project-environments"
import type { WorkspaceEnvironments } from "@/lib/project-environment/environment-choice"
import type { SetupPlace } from "@/lib/project-environment/setup-reuse"
import {
  getActiveRemoteTransport,
  subscribeActiveRemoteTransport,
} from "@/lib/tauri/transport-routing"
import {
  subscribeDrivenHostEnvironments,
  workspaceEnvironments,
} from "@/lib/workspace/environment-source"
import type { ProjectEnvironmentRun } from "@cognia/plugin-contract/types/project-environment"

const NO_ENVIRONMENTS: WorkspaceEnvironments = { defaultEnvironmentId: null, environments: [] }
const NO_RUNS: ReadonlyMap<string, ProjectEnvironmentRun> = new Map()

type LiveRead<T> =
  { status: "loading" } | { status: "ready"; value: T } | { status: "error"; error: string }

type Observe<T> = (onValue: (value: T) => void, onError: (cause: unknown) => void) => () => void

/** `read` again on every change of the tables it reads. */
function fromTables<T>(read: () => Promise<T>): Observe<T> {
  return (onValue, onError) => {
    // `Dexie.liveQuery`, not the named export: that is undefined under Jest.
    const subscription = Dexie.liveQuery(read).subscribe({ next: onValue, error: onError })
    return () => subscription.unsubscribe()
  }
}

/** Read from the Host this desktop drives, and again when it reports a change. */
function fromDrivenHost(projectId: string): Observe<WorkspaceEnvironments> {
  return (onValue, onError) => {
    let latest = 0
    const read = () => {
      const reading = ++latest
      workspaceEnvironments(projectId).then(
        (value) => reading === latest && onValue(value),
        (cause: unknown) => reading === latest && onError(cause)
      )
    }
    read()
    const unsubscribe = subscribeDrivenHostEnvironments(read)
    return () => {
      latest = -1
      unsubscribe()
    }
  }
}

/**
 * The latest value of what `key` names at `source`. A null key reads nothing.
 */
function useLiveRead<T>(key: string | null, source: unknown, observe: Observe<T>): LiveRead<T> {
  const [latest, setLatest] = useState<{ key: string; source: unknown; read: LiveRead<T> }>()
  useEffect(() => {
    if (key === null) return
    return observe(
      (value) => setLatest({ key, source, read: { status: "ready", value } }),
      (cause) => {
        const error = cause instanceof Error ? cause.message : String(cause)
        setLatest({ key, source, read: { status: "error", error } })
      }
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` and `source` stand for `observe`
  }, [key, source])
  // What was read for another key or from another Host is never shown for this one.
  return latest?.key === key && latest.source === source ? latest.read : { status: "loading" }
}

export interface ProjectEnvironmentsState extends WorkspaceEnvironments {
  /** Empty and without a default until it is "ready". */
  status: "loading" | "ready" | "error"
  error?: string
  retry(): void
}

export function useProjectEnvironments(projectId: string | undefined): ProjectEnvironmentsState {
  const [attempt, setAttempt] = useState(0)
  const driven = useSyncExternalStore(
    subscribeActiveRemoteTransport,
    getActiveRemoteTransport,
    () => null
  )
  const live = useLiveRead(
    projectId ? `${attempt}\0${projectId}` : null,
    driven,
    driven ? fromDrivenHost(projectId!) : fromTables(() => storedWorkspaceEnvironments(projectId!))
  )
  const retry = useCallback(() => setAttempt((count) => count + 1), [])
  return {
    status: live.status,
    ...(live.status === "ready" ? live.value : NO_ENVIRONMENTS),
    ...(live.status === "error" ? { error: live.error } : {}),
    retry,
  }
}

/** The last recorded setup of each environment in one place, by environment id. */
export function useLastEnvironmentRuns(
  projectId: string,
  place: SetupPlace
): ReadonlyMap<string, ProjectEnvironmentRun> {
  const live = useLiveRead(
    [projectId, place.hostKey, place.executionRoot, place.scope].join("\0"),
    null,
    fromTables(() => lastEnvironmentRuns(projectId, place))
  )
  return live.status === "ready" ? live.value : NO_RUNS
}
