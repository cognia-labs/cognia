import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { acceptsWorkspaceMove, hasActiveRemovalLease } from "@/lib/workspace/workspace-removal"
import {
  assertWorkspaceNotBeingRemoved,
  WorkspaceRemovalInProgressError,
} from "@/lib/workspace/workspace-removal-fence"

export type SessionWriteOperation =
  "send-message" | "continue-run" | "title" | "metadata" | "workspace-move" | "branch" | "delete"

export class SessionHandoffLockedError extends Error {
  readonly code = "session_handoff_locked"

  constructor(
    readonly sessionId: string,
    readonly ticketId: string,
    readonly operation: SessionWriteOperation
  ) {
    super(`Session ${sessionId} is read-only while handoff ${ticketId} is ${operation}-blocked`)
    this.name = "SessionHandoffLockedError"
  }
}

/** Refuse a write to a session frozen for a cross-host handoff. */
function assertSessionNotInHandoff(
  session: Pick<ChatSession, "id" | "handoffLock"> | null | undefined,
  operation: SessionWriteOperation
): void {
  if (!session?.handoffLock) return
  throw new SessionHandoffLockedError(session.id, session.handoffLock.ticketId, operation)
}

/**
 * The single write gate for sessions. Handoff protocol transitions update rows
 * directly inside their own Dexie transactions; every ordinary product
 * mutation must pass through this guard. It refuses a session frozen for a
 * cross-host handoff, and a session whose workspace is being removed
 * (`WorkspaceRemovalInProgressError`, `lib/workspace/workspace-removal-fence.ts`):
 * nothing new may start in a workspace between the removal's running check and
 * its cascade. Deleting the conversation stays allowed; the removal would
 * delete or move it anyway.
 */
export function assertSessionWritable(
  session:
    (Pick<ChatSession, "id" | "handoffLock"> & { projectId?: string | null }) | null | undefined,
  operation: SessionWriteOperation
): void {
  assertSessionNotInHandoff(session, operation)
  if (operation !== "delete") assertWorkspaceNotBeingRemoved(session?.projectId)
}

/** A destination can be archived or removed between routing and the write transaction. */
export function assertSessionMoveTarget(
  projectId: string,
  project: Pick<Project, "id" | "isArchived" | "metadata"> | undefined
): void {
  if (!acceptsWorkspaceMove(project)) throw new Error(`Workspace ${projectId} is unavailable`)
}

/**
 * Async counterpart of {@link assertSessionWritable} that also consults the
 * durable cross-process removal lease on `db.projects` (F27 / X11).
 */
export async function assertSessionWorkspaceLeaseFree(
  session:
    (Pick<ChatSession, "id" | "handoffLock"> & { projectId?: string | null }) | null | undefined,
  operation: SessionWriteOperation,
  db?: { projects?: { get(id: string): Promise<Pick<Project, "metadata"> | undefined> } }
): Promise<void> {
  assertSessionWritable(session, operation)
  if (operation === "delete" || !session?.projectId) return
  const targetDb = db ?? (await import("@/lib/db/schema")).getDb()
  if (!targetDb?.projects) return
  const project = await targetDb.projects.get(session.projectId)
  if (hasActiveRemovalLease(project)) {
    throw new WorkspaceRemovalInProgressError(session.projectId)
  }
}
