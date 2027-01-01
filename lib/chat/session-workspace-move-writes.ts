/**
 * The routed write for moving a conversation to another Workspace.
 *
 * Like archive and delete (`session-archive-writes.ts`), a move has two
 * carriers. On a paired client the Host owns the session rows, so the move
 * becomes a `session.workspace` HostState intent the Host re-plans against its
 * own rows and applies (`lib/sync/host-state-session-move.ts`); only a session
 * no Host takes is moved here. Writing it locally on a paired client would
 * rebuild the execution context against directories on the wrong machine and
 * leave the Host's row, the one every replica syncs from, where it was.
 *
 * The move is planned on this device first either way. The planner's refusals
 * (same or unknown workspace, archived, handed-off, running) need no round
 * trip to answer, and the Host re-checks every one of them against its own
 * rows, so a stale view here can only refuse early, never let a bad move
 * through.
 *
 * Plain async functions, not a hook: the refused-intent settlement
 * (`lib/sync/host-state-intent-settlement.ts`) replays a move locally against a
 * Host too old to know the intent, outside React.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import {
  planSessionMove,
  type MoveSessionPlan,
  type MoveSessionRefusal,
} from "@/lib/chat/move-session-workspace"
import { enqueueHostStateIntentIfAvailable } from "@/lib/db/mobile-outbound-queue"
import { restampSessionOwnedRows, sessionOwnedRowTables } from "@/lib/db/project-scope"
import { getDb } from "@/lib/db/schema"
import { updateSession } from "@/lib/db/sessions"
import { getExecutionBroker } from "@/lib/execution/broker"
import { useProjectStore } from "@/stores/project/project-store"
import { hasActiveRemovalLease, readRemovalMarker } from "@/lib/workspace/workspace-removal"
import { isWorkspaceBeingRemoved } from "@/lib/workspace/workspace-removal-fence"

/** What a surface needs to offer a move. The writer takes only the id. */
export type MovableSession = Pick<
  ChatSession,
  "id" | "projectId" | "handoffLock" | "archivedAt" | "collaboration"
>

/**
 * The conversation's own row. A list row is a projection without
 * `executionContext` (`lib/db/session-list.ts`), and planning from one rebuilt
 * an SSH conversation as a local one (W02), so no caller hands its row in.
 */
async function readMovedSession(sessionId: string): Promise<ChatSession> {
  const session = await getDb().sessions.get(sessionId)
  if (!session) throw new Error(`session workspace move: session ${sessionId} not found`)
  return session
}

export type SessionWorkspaceMoveResult =
  /** Moved on this device: the row, its context and both rosters are written. */
  | { status: "moved" }
  /**
   * Handed to the Host, which applies the move and confirms it through
   * `sessions` table sync. A refusal there (a turn the Host is running, a
   * workspace it does not hold) is settled by the outbound queue, like every
   * other routed conversation write.
   */
  | { status: "sent-to-host" }
  /** Refused before anything was written or sent. */
  | { status: "refused"; reason: MoveSessionRefusal }

type ProjectStoreState = ReturnType<typeof useProjectStore.getState>

/**
 * Plan the move against this device's rows. The project store is hydrated
 * first: its `persist()` is gated on `loaded`, so a move issued before the boot
 * initializer hydrated it would write the column and reach no roster.
 */
async function planOnThisDevice(
  session: ChatSession,
  targetId: string
): Promise<{ plan: MoveSessionPlan; store: ProjectStoreState }> {
  await useProjectStore.getState().load()
  const store = useProjectStore.getState()
  const db = getDb()
  const hasProjectsTable = Boolean(db.projects)
  const [folder, targetRow, sourceRow] = await Promise.all([
    session.folderId ? db.sessionFolders.get(session.folderId) : Promise.resolve(undefined),
    hasProjectsTable ? db.projects.get(targetId) : Promise.resolve(undefined),
    hasProjectsTable && session.projectId
      ? db.projects.get(session.projectId)
      : Promise.resolve(undefined),
  ])
  const storeTarget = store.projects.find((project) => project.id === targetId) ?? null
  const storeSource = session.projectId
    ? (store.projects.find((project) => project.id === session.projectId) ?? null)
    : null
  const now = Date.now()
  // When Dexie `projects` is present, it is the cross-process source of truth:
  // a missing `targetRow` means the workspace was already deleted elsewhere, so
  // never fall back to a stale in-memory `storeTarget` (F27 / X11).
  const targetCandidate = hasProjectsTable ? (targetRow ?? null) : storeTarget
  const sourceCandidate = hasProjectsTable ? (sourceRow ?? null) : storeSource
  const targetRemoving =
    isWorkspaceBeingRemoved(targetId) ||
    hasActiveRemovalLease(targetCandidate, now) ||
    readRemovalMarker(targetCandidate)?.done.includes("contents")
  const sourceRemoving = Boolean(
    session.projectId &&
    (isWorkspaceBeingRemoved(session.projectId) || hasActiveRemovalLease(sourceCandidate, now))
  )
  const plan = planSessionMove({
    session,
    folder,
    // A workspace whose removal is running (in-process or cross-process lease)
    // neither accepts incoming sessions nor lets sessions move out mid-removal (F27 / X11).
    target:
      targetCandidate && !targetCandidate.isArchived && !targetRemoving && !sourceRemoving
        ? targetCandidate
        : null,
    // The broker rather than the store slice: a conversation with no open
    // pane keeps streaming into Dexie, so a store-only check would call a
    // running background turn idle and let the move land underneath it.
    running: getExecutionBroker().hasActiveSession(session.id),
    now,
  })
  return { plan, store }
}

/** What a caller changes on the row in the same write as the move. */
export type SessionMoveExtras = Omit<Parameters<typeof updateSession>[1], "projectId">

/**
 * The writes a move is: the row, its rebuilt context, and the conversation's
 * own rows (messages, goals, plans, artifacts…) re-stamped with the new
 * workspace, so workspace-scoped reads and a later delete of the old workspace
 * follow it. One transaction, as the Host's applier does it
 * (`lib/sync/host-state-store.ts`): a move that stopped between them left a
 * conversation in one workspace and its contents in another, and a retry was
 * refused as "same workspace" (W06). Both rosters follow once it committed;
 * they are the project store's to write.
 */
async function writePlannedMove(
  sessionId: string,
  plan: Extract<MoveSessionPlan, { ok: true }>,
  store: ProjectStoreState,
  extras: SessionMoveExtras = {}
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", [db.sessions, db.projects, ...sessionOwnedRowTables(db)], async () => {
    await updateSession(sessionId, {
      ...extras,
      projectId: plan.projectId,
      executionContext: plan.executionContext,
      // A folder of the old workspace cannot hold it any more.
      ...(plan.clearFolder ? { folderId: undefined } : {}),
    })
    await restampSessionOwnedRows(sessionId, plan.projectId, Date.now(), db)
  })
  if (plan.previousProjectId) store.removeSessionFromProject(plan.previousProjectId, sessionId)
  store.addSessionToProject(plan.projectId, sessionId)
}

/**
 * Move a conversation to workspace `targetId`: refuse early, else hand it to the
 * Host when one takes it, else write it here. A failed local write throws.
 * `extras` are the caller's other changes to the row; the intent carries the
 * move alone, so they are written here when a Host takes it.
 */
export async function moveSessionWorkspaceRouted(
  sessionId: string,
  targetId: string,
  extras: SessionMoveExtras = {}
): Promise<SessionWorkspaceMoveResult> {
  const session = await readMovedSession(sessionId)
  const { plan, store } = await planOnThisDevice(session, targetId)
  if (!plan.ok) return { status: "refused", reason: plan.reason }
  const queued = await enqueueHostStateIntentIfAvailable({
    sessionId: session.id,
    action: { kind: "session.workspace", projectId: targetId },
  })
  if (queued) {
    if (Object.keys(extras).length > 0) await updateSession(session.id, extras)
    return { status: "sent-to-host" }
  }
  await writePlannedMove(session.id, plan, store, extras)
  return { status: "moved" }
}

/**
 * Move a session on this device only, reading its row from Dexie.
 *
 * For the outbound queue's settlement of a `session.workspace` intent a Host
 * too old to know it refused outright: on such a Host the conversation was
 * never Host-moved, so the honest fallback is the local move this client made
 * before routing existed. Throws when the row is gone.
 */
export async function moveSessionWorkspaceLocally(
  sessionId: string,
  targetId: string
): Promise<SessionWorkspaceMoveResult> {
  const session = await readMovedSession(sessionId)
  const { plan, store } = await planOnThisDevice(session, targetId)
  if (!plan.ok) return { status: "refused", reason: plan.reason }
  await writePlannedMove(sessionId, plan, store)
  return { status: "moved" }
}
