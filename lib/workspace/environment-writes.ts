/**
 * Saving and deleting a workspace's environments, where they are kept: here,
 * or on the Host this device works with (ADR-0281).
 *
 * An edit for a Host goes there with the revision it started from. The Host
 * asks its owner to approve that exact change (`HostConsentRequiredError` until
 * then; calling again with the same change picks the approval up) and answers
 * with what it stored. Nothing is written here before that. The owner is not
 * asked when this device already has a newer one from the Host. A phone or a web
 * page then takes the answer over into its copy of the Host's rows. A desktop
 * that drives the Host keeps none and reads them there.
 */

import {
  deleteProjectEnvironment,
  getProjectEnvironment,
  mirrorEnvironmentWrite,
  saveProjectEnvironment,
  type DeleteProjectEnvironmentInput,
  type EnvironmentWriteResult,
  type SaveProjectEnvironmentInput,
} from "@/lib/db/project-environments"
import { callWithChangeApproval } from "@/lib/task-workspace/user-action"
import { isRemoteHostActive } from "@/lib/tauri/transport-routing"
import { announceDrivenHostWrite, drivenHostEnvironments } from "@/lib/workspace/environment-source"
import { isPairedWorkspaceClient } from "@/lib/workspace/project-writes"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

export async function saveEnvironment(
  input: SaveProjectEnvironmentInput
): Promise<EnvironmentWriteResult> {
  const { id, projectId } = input.environment
  return write(projectId, id, input.baseRevision, {
    here: () => saveProjectEnvironment(input),
    onHost: (hostProjectId) =>
      callWithChangeApproval("project_environment_save", {
        ...input,
        environment: { ...input.environment, projectId: hostProjectId },
      }),
  })
}

export async function deleteEnvironment(
  input: DeleteProjectEnvironmentInput
): Promise<EnvironmentWriteResult> {
  return write(input.projectId, input.environmentId, input.baseRevision, {
    here: () => deleteProjectEnvironment(input),
    onHost: (hostProjectId) =>
      callWithChangeApproval("project_environment_delete", { ...input, projectId: hostProjectId }),
  })
}

async function write(
  projectId: string,
  environmentId: string,
  baseRevision: number | null,
  to: {
    here: () => Promise<EnvironmentWriteResult>
    onHost: (hostProjectId: string) => Promise<EnvironmentWriteResult>
  }
): Promise<EnvironmentWriteResult> {
  if (isRemoteHostActive()) {
    const host = await drivenHostEnvironments(projectId)
    if (!host) return to.here()
    const newer = newerThan(
      baseRevision,
      host.environments.find((row) => row.id === environmentId)
    )
    if (newer) return newer
    const result = await to.onHost(host.hostProjectId)
    announceDrivenHostWrite()
    return withProjectId(result, projectId)
  }
  if (!isPairedWorkspaceClient()) return to.here()
  const newer = newerThan(baseRevision, await getProjectEnvironment(environmentId))
  if (newer) return newer
  const result = await to.onHost(projectId)
  await mirrorEnvironmentWrite(projectId, environmentId, result)
  return result
}

function newerThan(
  baseRevision: number | null,
  known: ProjectEnvironment | undefined
): EnvironmentWriteResult | undefined {
  if (known && known.revision > (baseRevision ?? 0))
    return { ok: false, reason: "stale", current: known }
}

/** The Host's answer with the id this desktop has for the workspace. */
function withProjectId(result: EnvironmentWriteResult, projectId: string): EnvironmentWriteResult {
  const own = (row: ProjectEnvironment | null) => row && { ...row, projectId }
  if (result.ok) return { ...result, environment: own(result.environment) }
  return result.reason === "stale" ? { ...result, current: own(result.current) } : result
}
