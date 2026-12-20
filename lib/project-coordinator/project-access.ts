/**
 * Store accessor helpers for reading and updating a workspace's coordinator configuration.
 *
 * Centralizes project coordinator reads, patched writes, and pause-state checks
 * through the project store so updates persist and notify all UI subscribers.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type {
  Project,
  ProjectCoordinatorConfig,
} from "@cognia/plugin-contract/types/plugin/_compat"
import { useProjectStore } from "@/stores/project/project-store"
import { isProjectPausedConfig, patchCoordinatorConfig } from "./config"

/** Read/write interface for accessing a workspace's project coordinator config. */
export interface ProjectAccess {
  getProject: (projectId: string) => Project | undefined
  updateCoordinator: (projectId: string, patch: Partial<ProjectCoordinatorConfig>) => Project
}

/** Look up a workspace project record by ID from the project store. */
export function getProject(projectId: string): Project | undefined {
  return useProjectStore.getState().projects.find((project) => project.id === projectId)
}

/** Merge `patch` into the workspace's coordinator config; throws for an unknown workspace. */
export function updateCoordinator(
  projectId: string,
  patch: Partial<ProjectCoordinatorConfig>
): Project {
  const project = getProject(projectId)
  if (!project) throw new Error(`Workspace ${projectId} was not found`)
  useProjectStore.getState().updateProject(projectId, {
    coordinator: patchCoordinatorConfig(project.coordinator, patch),
  })
  return getProject(projectId) ?? project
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
