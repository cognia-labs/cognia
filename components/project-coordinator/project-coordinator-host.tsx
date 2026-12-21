"use client"

/**
 * Thin React shell mounting {@link createProjectCoordinatorHostController}
 * inside `AgentChatRuntimeProvider` (ADR-0204).
 *
 * Installs the renderer host adapter inside its mount effect (pure under
 * React 19 StrictMode), creates/starts/disposes one controller per mount cycle,
 * and feeds live project/thread snapshots into the pure TS controller.
 */

import { useEffect, useMemo, useRef } from "react"
import type { ChatSession } from "@cognia/agent-config-types"
import { useProjectStore } from "@/stores/project/project-store"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { useSessionRunStatusMap } from "@/hooks/chat/use-session-run-status-map"
import { ensureRendererProjectCoordinatorHostAdapter } from "@/hooks/project-coordinator/renderer-host-adapter"
import { resolveCoordinatorConfig } from "@/lib/project-coordinator/config"
import { listProjectThreads } from "@/lib/project-coordinator/thread-runtime"
import {
  AUTO_RESOLVE_INTERVAL_MS,
  COORDINATOR_HOLDER_ID,
  createProjectCoordinatorHostController,
  type CoordinatorHostSnapshot,
  type ProjectCoordinatorHostController,
} from "@/lib/project-coordinator/host-controller"

export { AUTO_RESOLVE_INTERVAL_MS, COORDINATOR_HOLDER_ID }

const EMPTY: Array<[string, ChatSession[]]> = []

export function ProjectCoordinatorHost() {
  const projects = useProjectStore((s) => s.projects)
  const coordinatorIds = useMemo(
    () =>
      projects
        .map((project) => resolveCoordinatorConfig(project))
        .filter((config) => config.enabled && config.sessionId)
        .map((config) => config.sessionId as string)
        .sort(),
    [projects]
  )
  const coordinatorKey = coordinatorIds.join(",")
  const pausedCoordinators = useMemo(
    () =>
      new Set(
        projects
          .map((project) => resolveCoordinatorConfig(project))
          .filter((config) => config.enabled && config.sessionId && config.paused)
          .map((config) => config.sessionId as string)
      ),
    [projects]
  )

  const threadsByCoordinator = useClientLiveQuery(
    () =>
      Promise.all(
        coordinatorIds.map(
          async (id) => [id, await listProjectThreads(id)] as [string, ChatSession[]]
        )
      ),
    [coordinatorKey],
    EMPTY
  )
  const statuses = useSessionRunStatusMap()

  const latestSnapshot: CoordinatorHostSnapshot = useMemo(
    () => ({
      coordinatorIds,
      pausedCoordinators,
      threadsByCoordinator: threadsByCoordinator ?? EMPTY,
      statusOf: (id) => statuses.get(id) ?? "idle",
    }),
    [coordinatorIds, pausedCoordinators, threadsByCoordinator, statuses]
  )

  const controllerRef = useRef<ProjectCoordinatorHostController | null>(null)

  useEffect(() => {
    ensureRendererProjectCoordinatorHostAdapter()
    const controller = createProjectCoordinatorHostController()
    controllerRef.current = controller
    controller.start()
    return () => {
      controller.dispose()
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [])

  useEffect(() => {
    controllerRef.current?.syncState(latestSnapshot)
  }, [latestSnapshot])

  return null
}
