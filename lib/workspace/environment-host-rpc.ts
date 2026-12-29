/**
 * `project_environment_list`, `_preview`, `_save` and `_delete` on the Host that
 * owns the environments (ADR-0281). For the two writes the RPC layer has checked
 * that the Host's owner approved exactly this change.
 */

import {
  deleteProjectEnvironment,
  EnvironmentInputError,
  environmentOutline,
  saveProjectEnvironment,
  storedWorkspaceEnvironments,
  type EnvironmentWriteResult,
} from "@/lib/db/project-environments"
import { getAllProjects } from "@/lib/db/projects"
import { BootstrapAgentValidationError } from "@/lib/project-environment/bootstrap-agent"
import type { WorkspaceEnvironments } from "@/lib/project-environment/environment-choice"
import {
  HostRequestInvalidError,
  parseEnvironmentDelete,
  parseEnvironmentList,
  parseEnvironmentPreview,
  parseEnvironmentSave,
} from "@/lib/project-environment/environment-request"
import type { EnvironmentForecast } from "@/lib/sandbox/run-forecast"
import { findProjectByRoot } from "@/lib/workspace/project-transfer"

/** What the Host has for one workspace. `project` is null when it has no such workspace. */
export interface HostEnvironments extends WorkspaceEnvironments {
  project: { id: string; name: string } | null
}

export type EnvironmentHostCommand =
  | "project_environment_list"
  | "project_environment_preview"
  | "project_environment_save"
  | "project_environment_delete"

export async function handleEnvironmentCommand(
  command: EnvironmentHostCommand,
  payload: unknown
): Promise<HostEnvironments | EnvironmentForecast | EnvironmentWriteResult> {
  if (command === "project_environment_list") return listForDevice(payload)
  if (command === "project_environment_preview") {
    const request = parseEnvironmentPreview(payload)
    const { forecastHere } = await import("@/lib/workspace/environment-forecast")
    return forecastHere(request)
  }
  const job =
    command === "project_environment_save"
      ? () => saveProjectEnvironment(parseEnvironmentSave(payload))
      : () => deleteProjectEnvironment(parseEnvironmentDelete(payload))
  try {
    const result = await job()
    if (result.ok) await followDefault()
    return result
  } catch (error) {
    if (error instanceof EnvironmentInputError || error instanceof BootstrapAgentValidationError) {
      throw new HostRequestInvalidError(error.message)
    }
    throw error
  }
}

async function listForDevice(payload: unknown): Promise<HostEnvironments> {
  const { projectId, rootPath } = parseEnvironmentList(payload)
  const projects = await getAllProjects()
  const project =
    projects.find((row) => row.id === projectId) ??
    (rootPath ? findProjectByRoot(projects, rootPath) : undefined)
  if (!project) return { project: null, defaultEnvironmentId: null, environments: [] }
  const { defaultEnvironmentId, environments } = await storedWorkspaceEnvironments(project.id)
  const isOwner = (payload as { pairedReader?: unknown }).pairedReader === "owner"
  return {
    project: { id: project.id, name: project.name },
    defaultEnvironmentId,
    environments: isOwner ? environments : environments.map(environmentOutline),
  }
}

/**
 * The write put the default on the stored project. A headless Host has no
 * screen that follows the table, and its next project edit would write the
 * old one back.
 */
async function followDefault(): Promise<void> {
  const { useProjectStore } = await import("@/stores/project/project-store")
  const store = useProjectStore.getState()
  if (store.loaded) store.adoptPersistedProjects(await getAllProjects())
}
