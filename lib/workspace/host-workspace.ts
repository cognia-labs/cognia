/**
 * A workspace of this device on another Host (ADR-0224, ADR-0281).
 *
 * The Host that runs the work owns the workspace's environments. A workspace
 * it already has is therefore looked up first, by id or by folder, and work
 * sent there joins it. Only a Host that has none is given a copy, with its
 * environments.
 */

import { issueHostAdminLease } from "@/lib/tauri/admin-lease"
import type { Transport } from "@/lib/tauri/transport-types"
import type { HostEnvironments } from "@/lib/workspace/environment-host-rpc"
import {
  parseProjectMutate,
  transferredEnvironments,
  type ProjectMutateResult,
  type TransferredProject,
} from "@/lib/workspace/project-transfer"
import { primaryRootOf } from "@/lib/workspace/roots"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

export type HostCaller = Pick<Transport, "call">

const APPROVAL_TTL_SECONDS = 120

/** What `host` has for `project`. Its `project` is null when it has no such workspace. */
export function hostWorkspaceOf(
  host: HostCaller,
  project: Pick<Project, "id" | "roots">
): Promise<HostEnvironments> {
  const rootPath = primaryRootOf(project)?.path
  return host.call<HostEnvironments>("project_environment_list", {
    projectId: project.id,
    ...(rootPath ? { rootPath } : {}),
  })
}

/**
 * One change on `host` whose owner approves exactly these arguments. While they
 * have not, it throws `HostConsentRequiredError`; the same change asked for
 * again afterwards goes through.
 */
export async function callApprovedOnHost<T>(
  host: HostCaller,
  command: string,
  args: Record<string, unknown>
): Promise<T> {
  const lease = await issueHostAdminLease([command], APPROVAL_TTL_SECONDS, host, args)
  return host.call<T>(command, { ...args, adminLease: lease.token })
}

/**
 * Make sure `host` has the workspace of `copy`, and answer the Host's id for it.
 *
 * One the Host made itself for the same folder is left as it is. One that came
 * from here is brought up to date, without environments: they are the Host's
 * since it got them. A new one takes them along, which its owner approves as
 * they are sent, so `operationId` has to stay the same when it is asked again.
 */
export async function placeWorkspaceOnHost(
  project: Project,
  copy: TransferredProject,
  on: { host: HostCaller; adminLease: () => Promise<string>; operationId: string }
): Promise<string> {
  const { project: found } = await hostWorkspaceOf(on.host, project)
  if (found && found.id !== project.id) return found.id
  const environments = found ? undefined : await transferredEnvironments(project)
  // Checked here as the Host will, so nobody is asked to approve what it refuses.
  const args = {
    ...parseProjectMutate({
      operation: "upsert",
      operationId: on.operationId,
      project: { ...copy, ...environments },
    }),
  }
  const placed = environments
    ? await callApprovedOnHost<ProjectMutateResult>(on.host, "project_mutate", args)
    : await on.host.call<ProjectMutateResult>("project_mutate", {
        ...args,
        adminLease: await on.adminLease(),
      })
  return placed.id
}
