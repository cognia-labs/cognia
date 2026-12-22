/**
 * The Host side of the workspace intents: `project.update`,
 * `project.archive` and `project.remove` from a paired client, carried out the
 * way this Host's own workspace manager carries them out.
 *
 * Through the project store, as `relinkMovedSessionRoster` relinks rosters:
 * its in-memory list, its persisted `projects` rows and the plugin events all
 * agree, and a hydrated store never writes an old row back over a change made
 * beside it. That is also why these run before the ledger commit, not inside
 * its transaction (a removal spans stages, native cleanup and schedules no
 * single transaction can hold): the service carries the intent out, then
 * commits the action as applied, or as rejected with the code below.
 *
 * The store's writers are the local ones (`updateProjectDurably`,
 * `deleteProject`), never the routing in `lib/workspace/project-writes.ts`:
 * this IS the Host, and a Host does not hand its own writes on.
 */

import { nanoid } from "nanoid"

import type {
  AllowedHostStateIntent,
  HostStateProjectChanges,
  HostStateProjectRoot,
} from "@cognia/agent-config-types/host-state"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { WorkspaceRoot } from "@cognia/plugin-contract/types/workspace/index"
import { DEFAULT_PROJECT_ID } from "@/lib/db/project-defaults"
import { IssueRunActiveError } from "@/lib/db/issue-runs"
import { WorkspaceAppsUnconfirmedError } from "@/lib/db/project-scope"
import { getDb } from "@/lib/db/schema"
import { normalizeRoots } from "@/lib/workspace/roots"
import { WorkspaceRemovalInProgressError } from "@/lib/workspace/workspace-removal-fence"
import {
  WorkspaceBusyError,
  WorkspaceRemovalIncompleteError,
} from "@/lib/workspace/workspace-removal"

export type HostProjectIntent = Extract<
  AllowedHostStateIntent,
  { kind: "project.update" | "project.archive" | "project.remove" }
>

export interface HostProjectRejection {
  code: string
  message: string
}

export function isHostProjectIntent(intent: AllowedHostStateIntent): intent is HostProjectIntent {
  return (
    intent.kind === "project.update" ||
    intent.kind === "project.archive" ||
    intent.kind === "project.remove"
  )
}

/**
 * The folder list a `project.update` names, as this Host stores it: a folder
 * already on the workspace keeps its id, so nothing keyed by it moves.
 */
function rootsFromWire(
  wire: readonly HostStateProjectRoot[],
  current: readonly WorkspaceRoot[]
): WorkspaceRoot[] {
  const byPath = new Map(current.map((root) => [root.path, root.id]))
  return normalizeRoots(
    wire.map((root) => {
      const path = root.path.trim()
      return {
        id: byPath.get(path) ?? `root-${nanoid()}`,
        path,
        ...(root.label?.trim() ? { label: root.label.trim() } : {}),
        ...(root.isPrimary ? { isPrimary: true } : {}),
      }
    })
  )
}

/** The store update a change set makes, normalized as the manager normalizes it. */
export function projectUpdatesFromChanges(
  changes: HostStateProjectChanges,
  current: Pick<Project, "roots">
): Partial<Project> {
  const updates: Partial<Project> = {}
  if (changes.name !== undefined) updates.name = changes.name.trim()
  if (changes.description !== undefined) {
    updates.description = changes.description?.trim() || undefined
  }
  if (changes.customInstructions !== undefined) {
    updates.customInstructions = changes.customInstructions?.trim() || undefined
  }
  if (changes.tags !== undefined) {
    const tags = [...new Set((changes.tags ?? []).map((tag) => tag.trim()).filter(Boolean))]
    updates.tags = tags.length > 0 ? tags : undefined
  }
  if (changes.defaultCharacterId !== undefined) {
    updates.defaultCharacterId = changes.defaultCharacterId || undefined
  }
  if (changes.roots !== undefined) updates.roots = rootsFromWire(changes.roots, current.roots ?? [])
  return updates
}

/**
 * Preconditions read from this Host's rows: the workspace exists, and Default
 * (where every removed workspace's contents land) is neither archived nor
 * removed. Busy and locked conversations are the store's own admission, so a
 * removal is refused there with the same codes a desktop removal gets.
 */
export async function validateHostProjectIntent(
  intent: HostProjectIntent
): Promise<HostProjectRejection | undefined> {
  const project = await getDb().projects.get(intent.projectId)
  if (!project) {
    return {
      code: "host_state_project_not_found",
      message: "The workspace does not exist on this Host.",
    }
  }
  if (intent.projectId === DEFAULT_PROJECT_ID && intent.kind !== "project.update") {
    return {
      code: "host_state_project_default",
      message: "Default can't be archived or removed.",
    }
  }
  return undefined
}

/**
 * Carry a workspace intent out through the project store. Rejects with the
 * store's own errors; {@link hostProjectIntentRejection} turns them into the
 * receipt's code.
 */
export async function applyHostProjectIntent(intent: HostProjectIntent): Promise<void> {
  const { useProjectStore, pickFallbackActiveProject } =
    await import("@/stores/project/project-store")
  // `persist()` and the removal admission both need a hydrated store, and a
  // headless Host may never have mounted the initializer that loads it.
  await useProjectStore.getState().load()
  const store = useProjectStore.getState()
  const current = store.projects.find((project) => project.id === intent.projectId)
  if (!current) throw new HostProjectNotFoundError(intent.projectId)
  switch (intent.kind) {
    case "project.update":
      await store.updateProjectDurably(
        intent.projectId,
        projectUpdatesFromChanges(intent.changes, current)
      )
      return
    case "project.archive": {
      await store.updateProjectDurably(intent.projectId, { isArchived: intent.archived })
      // An archived workspace is out of every picker, so it cannot stay the
      // one this Host works in: the pointer moves as the manager moves it.
      const after = useProjectStore.getState()
      if (intent.archived && after.activeProjectId === intent.projectId) {
        const fallback = pickFallbackActiveProject(after.projects, intent.projectId)
        after.setActiveProject(fallback?.id ?? null)
      }
      return
    }
    case "project.remove":
      await store.deleteProject(intent.projectId, intent.mode)
      return
  }
}

/** The workspace went away between validation and the write. */
export class HostProjectNotFoundError extends Error {
  readonly code = "host_state_project_not_found"
  constructor(readonly projectId: string) {
    super(`host_state_project_not_found:${projectId}`)
    this.name = "HostProjectNotFoundError"
  }
}

/**
 * The receipt rejection for a workspace intent the store refused, one code per
 * reason so a client (and a log) can tell why without parsing the message.
 * `null` for an error that is not a refusal: the service still answers with a
 * generic failure rather than failing the whole submit.
 */
export function hostProjectIntentRejection(error: unknown): HostProjectRejection | null {
  if (error instanceof HostProjectNotFoundError) {
    return { code: error.code, message: "The workspace does not exist on this Host." }
  }
  if (error instanceof WorkspaceBusyError) {
    return {
      code: `${error.code}_${error.reason.replace(/-/g, "_")}`,
      message:
        error.reason === "session-running"
          ? "A conversation in the workspace is still running."
          : "A conversation in the workspace is held for a handoff.",
    }
  }
  if (error instanceof IssueRunActiveError) {
    return {
      code: "workspace_issue_run_active",
      message: "An agent is still working on an issue in the workspace.",
    }
  }
  if (error instanceof WorkspaceAppsUnconfirmedError) {
    return {
      code: error.code,
      message: "Apps made in the workspace are installed on this Host. Delete it there.",
    }
  }
  if (error instanceof WorkspaceRemovalInProgressError) {
    return { code: error.code, message: "The workspace is already being removed." }
  }
  if (error instanceof WorkspaceRemovalIncompleteError) {
    return {
      code: error.code,
      message: "The removal stopped part way; send it again to finish.",
    }
  }
  return null
}
