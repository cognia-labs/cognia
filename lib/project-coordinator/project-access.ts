/**
 * Host-adapter accessor helpers for reading and updating a workspace's
 * coordinator configuration.
 *
 * Delegates reads and writes through {@link getProjectCoordinatorHostAdapter}
 * so `lib/project-coordinator/` stays decoupled from Zustand stores and React
 * while remaining live on the desktop renderer and headless hosts alike.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type {
  Project,
  ProjectCoordinatorConfig,
} from "@cognia/plugin-contract/types/plugin/_compat"
import { isProjectPausedConfig } from "./config"
import { getProjectCoordinatorHostAdapter } from "./host-adapter"

/** Read/write interface for accessing a workspace's project coordinator config. */
export interface ProjectAccess {
  getProject: (projectId: string) => Project | undefined
  updateCoordinator: (projectId: string, patch: Partial<ProjectCoordinatorConfig>) => Project
}

/** Look up a workspace project record by ID from the active host adapter. */
export function getProject(projectId: string): Project | undefined {
  return getProjectCoordinatorHostAdapter().getProject(projectId)
}

/** Merge `patch` into the workspace's coordinator config; throws for an unknown workspace. */
export function updateCoordinator(
  projectId: string,
  patch: Partial<ProjectCoordinatorConfig>
): Project {
  return getProjectCoordinatorHostAdapter().updateCoordinator(projectId, patch)
}

export const projectAccess: ProjectAccess = { getProject, updateCoordinator }

/** Is this project's coordination paused (ADR-0204)? Unknown workspaces are not. */
export function isProjectPaused(
  projectId: string | undefined,
  read: ProjectAccess["getProject"] = getProject
): boolean {
  return isProjectPausedConfig(projectId ? read(projectId) : undefined)
}

/**
 * The send-admission check: true when `session` is a project coordinator or
 * thread whose project is paused. Ordinary conversations in the same
 * workspace are not project work and keep running.
 */
export function isProjectRoleSessionPaused(
  session: Pick<ChatSession, "projectRole" | "projectId"> | null | undefined,
  read: ProjectAccess["getProject"] = getProject
): boolean {
  return Boolean(session?.projectRole) && isProjectPaused(session?.projectId, read)
}
