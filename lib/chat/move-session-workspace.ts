/**
 * Move a conversation to a different Workspace.
 *
 * Attribution alone is not enough: a session also carries a durable
 * `executionContext` naming a workspace binding, root leases and a managed
 * worktree. Changing only `projectId` would produce a conversation that BELONGS
 * to one project while still running in another's directory — the precise
 * mis-attribution the send path was just fixed to stop producing, made
 * permanent and persisted.
 *
 * So the execution context is rebuilt against the destination. The old managed
 * worktree is deliberately left on disk and unreferenced rather than removed:
 * it holds work the user may not have applied, and ADR-0111 requires an
 * unowned directory never be reclaimed automatically. Patch sets and snapshots
 * recorded against the old paths stay readable and are NOT rewritten — history
 * describes what happened, not where the conversation lives now.
 *
 * Refused while the conversation is running: the turn in flight holds a bundle
 * turn lease against the old workspace, and re-pointing underneath it would
 * settle its patches into a directory nobody is watching.
 *
 * A conversation bound to a lightweight SSH workspace (ADR-0082 D1.2) works in
 * a folder on another machine whichever workspace lists it: the move re-files
 * it and keeps its binding. Rebuilding the context would silently turn it into
 * a local conversation in the destination's checkout.
 *
 * A shared conversation is never moved from here: the collaboration server
 * decides which workspace its room is in, and the next sync would take it back.
 * When the server does move the room, the sync moves the conversation
 * (`relocateSharedProjection`, `lib/collab/shared-chat-relocation.ts`).
 */

import type { ChatSession, SessionFolder } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"
import { createSessionExecutionContext } from "@/lib/task-workspace/session-execution-context"
import { createManagedWorkspaceContext } from "@/lib/task-workspace/managed-workspace"
import { DEFAULT_EXECUTION_LOCATION } from "@/lib/workspace/repo-declared"
import { primaryRootOf } from "@/lib/workspace/roots"

export type MoveSessionRefusal =
  | "same-workspace"
  | "unknown-workspace"
  | "session-running"
  | "session-locked"
  | "session-archived"
  | "session-shared"

export interface MoveSessionInput {
  session: Pick<
    ChatSession,
    "id" | "projectId" | "executionContext" | "handoffLock" | "archivedAt" | "collaboration"
  >
  /**
   * The folder the conversation is filed in, if any. Folders belong to a
   * workspace; one that cannot hold the conversation in its new workspace is
   * dropped by the move rather than left pointing across workspaces.
   */
  folder?: Pick<SessionFolder, "projectId"> | null
  target: Pick<Project, "id" | "roots" | "defaultExecutionLocation"> | null
  /** True while a turn is in flight for this session. */
  running: boolean
  now: number
}

export type MoveSessionPlan =
  | { ok: false; reason: MoveSessionRefusal }
  | {
      ok: true
      projectId: string
      previousProjectId?: string
      executionContext: SessionExecutionContext
      /** The conversation's folder belongs to the old workspace; unfile it. */
      clearFolder: boolean
    }

/** The execution context a conversation runs in once it belongs to `target`. */
export function sessionContextInWorkspace(
  session: Pick<ChatSession, "id" | "executionContext">,
  target: Pick<Project, "id" | "roots" | "defaultExecutionLocation">,
  now: number
): SessionExecutionContext {
  if (session.executionContext?.workspaceBinding?.kind === "ssh") {
    // Sync `projectId` to the target project so environment and policy
    // resolution never reads from the old project (FE04).
    return { ...session.executionContext, projectId: target.id }
  }
  const root = primaryRootOf(target)
  return root
    ? createSessionExecutionContext({
        sessionId: session.id,
        projectId: target.id,
        projectRoot: root.path,
        ...(root.id ? { rootId: root.id } : {}),
        requestedLocation: target.defaultExecutionLocation ?? DEFAULT_EXECUTION_LOCATION,
        isGitRepository: false,
        now,
      })
    : createManagedWorkspaceContext(session.id, now, undefined, target.id)
}

/**
 * Decide the move. Pure: the caller performs the Dexie write and the store
 * link/unlink, so the refusal reasons are testable without a database.
 */
export function planSessionMove(input: MoveSessionInput): MoveSessionPlan {
  const { session, target, running, now } = input
  if (!target) return { ok: false, reason: "unknown-workspace" }
  if (session.projectId === target.id) return { ok: false, reason: "same-workspace" }
  if (session.collaboration) return { ok: false, reason: "session-shared" }
  // A handed-off session is read-only by contract (ADR-0103); moving it would
  // write to a row the owning host believes it controls.
  if (session.handoffLock) return { ok: false, reason: "session-locked" }
  // An archived conversation is frozen in place (ADR-0213): it keeps its
  // workspace, pin and folder so a restore puts it back where it was.
  if (session.archivedAt != null) return { ok: false, reason: "session-archived" }
  if (running) return { ok: false, reason: "session-running" }

  return {
    ok: true,
    projectId: target.id,
    ...(session.projectId ? { previousProjectId: session.projectId } : {}),
    executionContext: sessionContextInWorkspace(session, target, now),
    // `folderAcceptsSession`'s rule: a folder with no workspace takes any
    // conversation, a scoped folder only its own workspace's.
    clearFolder: Boolean(input.folder?.projectId && input.folder.projectId !== target.id),
  }
}
