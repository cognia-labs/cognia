/**
 * Where a window finds the environments of a workspace it works in (ADR-0281).
 *
 * The Host that runs the work owns them. That is this database for a Host's own
 * window, and also for a phone or a web page, whose rows are the Host's own by
 * table sync. A desktop that drives another Host still has its own database, so
 * it asks that Host. A workspace the Host does not have yet is read here:
 * these environments go along when the Host creates it.
 */

import { getDb } from "@/lib/db/schema"
import { storedWorkspaceEnvironments } from "@/lib/db/project-environments"
import {
  chooseEnvironment,
  environmentWorkspaceOf,
  type ChosenEnvironment,
  type WorkspaceEnvironments,
} from "@/lib/project-environment/environment-choice"
import { getActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { hostWorkspaceOf } from "@/lib/workspace/host-workspace"
import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"

/** A driven Host's answer for a workspace it has. */
export interface DrivenHostEnvironments extends WorkspaceEnvironments {
  /** The Host's own id for the workspace; it may have been made there separately. */
  hostProjectId: string
}

/**
 * What the Host this desktop drives has for a workspace. Null when it drives
 * none, or that Host has no such workspace. The rows carry this desktop's id
 * for the workspace, as every caller here knows it.
 */
export async function drivenHostEnvironments(
  projectId: string
): Promise<DrivenHostEnvironments | null> {
  const remote = getActiveRemoteTransport()
  if (!remote) return null
  const project = await getDb().projects.get(projectId)
  const { project: found, ...held } = await hostWorkspaceOf(
    remote,
    project ?? { id: projectId, roots: [] }
  )
  if (!found) return null
  return {
    hostProjectId: found.id,
    defaultEnvironmentId: held.defaultEnvironmentId,
    environments: held.environments.map((environment) => ({ ...environment, projectId })),
  }
}

export async function workspaceEnvironments(projectId: string): Promise<WorkspaceEnvironments> {
  return (await drivenHostEnvironments(projectId)) ?? storedWorkspaceEnvironments(projectId)
}

/** What `choice` stands for where this window's work in the workspace runs. */
export async function workspaceEnvironmentChoice(
  projectId: string,
  choice: EnvironmentChoice | undefined
): Promise<ChosenEnvironment> {
  // No need to ask a Host what nothing stands for.
  if (choice?.kind === "none") return { kind: "none" }
  return chooseEnvironment(await workspaceEnvironments(projectId), choice)
}

/** The environment a conversation of this window works in. */
export async function conversationEnvironment(
  context: SessionExecutionContext | undefined
): Promise<ChosenEnvironment> {
  const projectId = environmentWorkspaceOf(context)
  return projectId ? workspaceEnvironmentChoice(projectId, context?.environment) : { kind: "none" }
}

const writeListeners = new Set<() => void>()

/** This window changed environments on the Host it drives. */
export function announceDrivenHostWrite(): void {
  for (const listener of writeListeners) listener()
}

/** Tell `onChange` when the driven Host's environments may have changed. */
export function subscribeDrivenHostEnvironments(onChange: () => void): () => void {
  writeListeners.add(onChange)
  const unsubscribe = getActiveRemoteTransport()?.subscribe<{ table?: string }>(
    "sync://invalidate",
    (notice) => {
      const table = notice?.table
      // A notice without a table follows a lost connection: anything may have changed.
      if (!table || table === "projectEnvironments" || table === "projects") onChange()
    }
  )
  return () => {
    writeListeners.delete(onChange)
    unsubscribe?.()
  }
}
