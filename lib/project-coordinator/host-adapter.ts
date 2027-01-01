/**
 * Platform-agnostic host adapter contract for project coordination (ADR-0204).
 *
 * Keeps `lib/project-coordinator/` free of React, hooks, and Zustand store
 * dependencies. The desktop renderer installs its adapter from
 * `hooks/project-coordinator/renderer-host-adapter.ts`; headless hosts and
 * tests can register their own adapter (including a Dexie-backed project cache)
 * without loading any UI modules.
 */

import type { UIMessage } from "ai"
import type { ChatStatus } from "@cognia/plugin-contract/stores/chat/chat-store"
import type { BuiltinEngine } from "@cognia/plugin-contract/types/agent-config/runtime-ref"
import type {
  Project,
  ProjectCoordinatorConfig,
} from "@cognia/plugin-contract/types/plugin/_compat"
import { changeProject, getAllProjects } from "@/lib/db/projects"
import { patchCoordinatorConfig } from "./config"

/** Minimal per-session slice view needed to detect settled thread turns. */
export interface ThreadSliceView {
  status: ChatStatus
  messages: readonly UIMessage[]
  errorMessage?: string | null
  errorDiagnostic?: { message?: string } | null
}

/** Locally enabled external CLI harness surfaced to coordinator thread dispatch. */
export interface ExternalRuntimeOption {
  agentId: string
  name: string
  protocol?: string
}

/** Host capabilities required by project coordination outside pure Dexie reads. */
export interface ProjectCoordinatorHostAdapter {
  /** Submit coordinator-written text into a session (null when no chat runtime is mounted). */
  submitMessage(sessionId: string, text: string): Promise<boolean> | null
  /** Fire-and-forget coordinator seed message; false when no chat runtime is mounted. */
  sendMessage(sessionId: string, text: string): boolean
  /** Stop an in-flight turn in a session. */
  stopTurn(sessionId: string): Promise<boolean>
  /** Acquire a background hold keeping a headless session slice alive without a pane. */
  holdSession(sessionId: string, holderId: string): void
  /** Release a previously acquired background hold. */
  releaseSessionHold(sessionId: string, holderId: string): void
  /** Live turn status for a session. */
  statusOf(sessionId: string): ChatStatus
  /** Pending human-in-the-loop approval count for a session. */
  pendingApprovalsCount(sessionId: string): number
  /** Subscribe to live session slice transitions; returns an unsubscribe callback. */
  subscribeSessions(
    listener: (
      next: Readonly<Record<string, ThreadSliceView>>,
      previous: Readonly<Record<string, ThreadSliceView>>
    ) => void
  ): () => void
  /** Read a workspace project record synchronously from the host's live view. */
  getProject(projectId: string): Project | undefined
  /** List all workspace project records from the host's live view. */
  listProjects(): readonly Project[]
  /** Persist a coordinator config patch onto a workspace project record. */
  updateCoordinator(projectId: string, patch: Partial<ProjectCoordinatorConfig>): Project
  /** List locally configured and enabled external agent harnesses. */
  listExternalRuntimes(): readonly ExternalRuntimeOption[]
  /** Preferred builtin sidecar engine when a role specifies a builtin provider without a lane. */
  defaultBuiltinEngine(): BuiltinEngine
}

const DEFAULT_BUILTIN_ENGINE: BuiltinEngine = "claude-agent-sdk"

/** Safe no-op adapter used when no host runtime is registered yet. */
export function createNoopProjectCoordinatorHostAdapter(): ProjectCoordinatorHostAdapter {
  return {
    submitMessage: () => null,
    sendMessage: () => false,
    stopTurn: async () => false,
    holdSession: () => undefined,
    releaseSessionHold: () => undefined,
    statusOf: () => "idle",
    pendingApprovalsCount: () => 0,
    subscribeSessions: () => () => undefined,
    getProject: () => undefined,
    listProjects: () => [],
    updateCoordinator: (projectId) => {
      throw new Error(`Workspace ${projectId} was not found`)
    },
    listExternalRuntimes: () => [],
    defaultBuiltinEngine: () => DEFAULT_BUILTIN_ENGINE,
  }
}

const NOOP_ADAPTER = createNoopProjectCoordinatorHostAdapter()
let activeAdapter: ProjectCoordinatorHostAdapter | null = null

/** Register the active host adapter; returns an unregister handle scoped to this registration. */
export function registerProjectCoordinatorHostAdapter(
  adapter: ProjectCoordinatorHostAdapter
): () => void {
  activeAdapter = adapter
  return () => {
    if (activeAdapter === adapter) activeAdapter = null
  }
}

/** Return the active host adapter, or the safe no-op fallback when none is registered. */
export function getProjectCoordinatorHostAdapter(): ProjectCoordinatorHostAdapter {
  return activeAdapter ?? NOOP_ADAPTER
}

/** True when a concrete host adapter (renderer or headless) is registered. */
export function hasProjectCoordinatorHostAdapter(): boolean {
  return activeAdapter !== null
}

/** Test helper to clear any registered adapter. */
export function __resetProjectCoordinatorHostAdapterForTesting(): void {
  activeAdapter = null
}

/**
 * Lightweight Dexie-backed project cache for non-Zustand hosts (headless brain,
 * CLI, or tests). Hydrate with `refresh()` at startup; synchronous reads serve
 * from memory and `updateCoordinator` writes through to IndexedDB/SQLite.
 */
export interface DexieProjectAccessCache {
  refresh(): Promise<readonly Project[]>
  getProject(projectId: string): Project | undefined
  listProjects(): readonly Project[]
  updateCoordinator(projectId: string, patch: Partial<ProjectCoordinatorConfig>): Project
}

export function createDexieProjectAccessCache(
  deps: {
    getAllProjects: () => Promise<Project[]>
    changeProject: (id: string, change: (stored: Project) => Project) => Promise<Project>
    now?: () => number
    onPersistError?: (projectId: string, error: unknown) => void
  } = { getAllProjects, changeProject }
): DexieProjectAccessCache {
  const byId = new Map<string, Project>()
  const now = deps.now ?? Date.now
  return {
    async refresh() {
      const rows = await deps.getAllProjects()
      byId.clear()
      for (const project of rows) byId.set(project.id, project)
      return rows
    },
    getProject(projectId) {
      return byId.get(projectId)
    },
    listProjects() {
      return [...byId.values()]
    },
    updateCoordinator(projectId, patch) {
      const current = byId.get(projectId)
      if (!current) throw new Error(`Workspace ${projectId} was not found`)
      const at = new Date(now())
      const change = (row: Project): Project => ({
        ...row,
        coordinator: patchCoordinatorConfig(row.coordinator, patch),
        updatedAt: at,
      })
      const updated = change(current)
      byId.set(projectId, updated)
      void deps
        .changeProject(projectId, change)
        .catch((error) => deps.onPersistError?.(projectId, error))
      return updated
    },
  }
}
