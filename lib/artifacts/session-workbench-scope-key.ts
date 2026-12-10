/**
 * The Context Workbench scope key standing in for "this conversation" inside
 * the chat right rail, and the id of the panel that opens on it by default.
 *
 * Built in one pure place because more than one module needs the identical
 * string: the dock's session surface uses it as its own layout scope, the
 * artifact surface hands it to the workbench so `scope: "session"` panels
 * record their activation against the conversation, and the session-focus
 * seam reads the layout under it to decide whether an idle dock should park.
 * Kept free of React so that seam (a store subscriber) can import it.
 */

/** The dock's own workbench host key — pairs with `useContextWorkbenchInstanceId`. */
export const ARTIFACT_DOCK_WORKBENCH_HOST_KEY = "artifact"

/**
 * The session surface's artifact-list panel — the one a conversation with no
 * artifacts shows as "No artifacts yet". Both dock surfaces register the list
 * under this id.
 */
export const SESSION_ARTIFACT_LIST_PANEL_ID = "artifacts"

/**
 * The desktop dock's start page (ADR-0214, D7) — what a conversation with
 * nothing recorded opens on, in place of the empty artifact list.
 */
export const NEW_TAB_PANEL_ID = "new-tab"

/**
 * The session surface's Tasks panel: the agent's current task list and the
 * conversation's plans. Its id predates the merge of the two and stays `plan`
 * so stored tab orders and panel layouts keep finding it.
 */
export const SESSION_TASKS_PANEL_ID = "plan"

/**
 * The session surface's sidechat panel, where a `spawn_task` handoff lands
 * (`lib/tasks/spawn-task-dispatch.ts`).
 */
export const SIDECHAT_PANEL_ID = "session-sidechat"

/**
 * The dock's file tabs (ADR-0267): each does one job. The Workspace tab is the
 * disk and its editor, Conversation changes the ledger, Source Control git,
 * Project the workspace's overview, and Pro IDE the embedded code-server. The
 * Conversation files tab is the filespace module's
 * (`CONVERSATION_FILES_PANEL_ID`). Declared here, beside the other panel ids
 * stores and seams read, so the reveal store can name a tab without importing
 * the panels.
 */
export const WORKSPACE_PANEL_ID = "workspace"
export const CONVERSATION_CHANGES_PANEL_ID = "conversation-changes"
export const SOURCE_CONTROL_PANEL_ID = "source-control"
export const PROJECT_OVERVIEW_PANEL_ID = "project-overview"
export const PRO_IDE_PANEL_ID = "pro-ide"

export function sessionWorkbenchScopeKey(
  workbenchInstanceId: string,
  activeSessionId: string | null
): string {
  return `${workbenchInstanceId}::session:${activeSessionId ?? "none"}`
}
