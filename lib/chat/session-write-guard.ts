import type { ChatSession } from "@cognia/agent-config-types"
import { assertWorkspaceNotBeingRemoved } from "@/lib/workspace/workspace-removal-fence"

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
export function assertSessionNotInHandoff(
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
