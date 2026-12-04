/**
 * The admission a workspace removal holds while it runs (F27).
 *
 * Removing a workspace moves or deletes every conversation in it across
 * several awaits: the dialog's check that nothing runs there, the issue-run
 * check, the cascade transaction, the schedule rebind. Without a shared fence
 * a turn started, a message appended, a conversation moved in or a handoff
 * frozen between the check and the cascade landed in a workspace that was
 * about to be emptied.
 *
 * The removal takes the fence first, then checks what is already running, and
 * holds it until it ends. While it is held:
 * - every session write that passes `assertSessionWritable`
 *   (`lib/chat/session-write-guard.ts`) — message appends, run continuations,
 *   metadata, moves — of a conversation in the workspace is refused, so nothing
 *   new starts there after the running check;
 * - a conversation cannot be moved into it (`planSessionMove`);
 * - a handoff cannot freeze one of its conversations
 *   (`lib/thread-handoff/service.ts`).
 *
 * In memory, per process, on purpose: the removal, the runs it fences and the
 * database they write all live in the same process. A removal that a crash
 * interrupted holds no fence; its durable marker (`stores/project/project-store.ts`)
 * says how far it got and Retry takes the fence again.
 *
 * A leaf module: the session write guard imports it from `lib/db` callers.
 */

export class WorkspaceRemovalInProgressError extends Error {
  readonly code = "workspace_removal_in_progress"

  constructor(readonly projectId: string) {
    super(`Workspace ${projectId} is being removed`)
    this.name = "WorkspaceRemovalInProgressError"
  }
}

const fenced = new Set<string>()

/**
 * Take the fence for `projectId`. Returns its release; throws
 * {@link WorkspaceRemovalInProgressError} when another removal holds it.
 */
export function fenceWorkspaceForRemoval(projectId: string): () => void {
  if (fenced.has(projectId)) throw new WorkspaceRemovalInProgressError(projectId)
  fenced.add(projectId)
  let released = false
  return () => {
    if (released) return
    released = true
    fenced.delete(projectId)
  }
}

/** Whether a removal of `projectId` is running in this process. */
export function isWorkspaceBeingRemoved(projectId: string | null | undefined): boolean {
  return Boolean(projectId && fenced.has(projectId))
}

/** Refuse a write into a workspace whose removal is running. */
export function assertWorkspaceNotBeingRemoved(projectId: string | null | undefined): void {
  if (projectId && fenced.has(projectId)) throw new WorkspaceRemovalInProgressError(projectId)
}
