/**
 * Bring one conversation on screen from anywhere else in the app.
 *
 * Every "open this conversation" that starts outside the conversation list —
 * the ⌘K palette, the Control Center, an Inbox thread's "open in chat", a
 * scheduled run's link — needs the same three things, and each one that was
 * skipped showed up as its own bug:
 *
 * - **The workspace.** The chat pane only reads the active workspace's
 *   conversations (`useSessions`), so a conversation of another workspace is
 *   followed there first; focusing it without the switch left the pane on
 *   whatever was open before.
 * - **The guild.** A team conversation opens under its team, a direct one
 *   under Direct Messages (`guildFromSession`), never a fixed guild.
 * - **Its row.** The list's own narrowing (a folded folder or group, a search
 *   still in the field, the other archive view) can hide it, so the list is
 *   asked once to reveal it (`requestConversationReveal`,
 *   `hooks/chat/use-conversation-reveal.ts`), the same request a new
 *   conversation makes. The list undoes only what actually hides the row.
 *
 * Routing to the chat pane is the caller's: only it knows whether it is
 * already there.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import { toast } from "sonner"

import { guildFromSession } from "@/lib/chat/session-guild"
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { requestWorkspaceDialog } from "@/lib/workspace/workspace-dialog-request"
import { useProjectStore } from "@/stores/project/project-store"
import { useUIStore } from "@/stores/ui"

/**
 * Make the workspace `session` lives in the active one.
 *
 * `false` when it cannot be: an archived workspace, or one being removed,
 * refuses to become active, and the chat pane reads only the active
 * workspace's conversations. The conversation has nowhere to open then, so the
 * caller must not select it — it would stand in a workspace it does not belong
 * to, with an empty pane. The reason is told here, with the way to the
 * workspace's own page to restore it, so every way in says the same thing.
 */
export function followSessionWorkspace(
  session: Pick<ChatSession, "projectId"> | null | undefined
): boolean {
  const projectId = session?.projectId
  const { activeProjectId, setActiveProject } = useProjectStore.getState()
  if (!projectId || projectId === activeProjectId) return true
  if (setActiveProject(projectId) !== false) return true
  void announceClosedWorkspace(projectId)
  return false
}

async function announceClosedWorkspace(projectId: string): Promise<void> {
  const t = await getRuntimeTranslator("workspace.switcher")
  const project = useProjectStore.getState().projects.find((p) => p.id === projectId)
  const name = project?.name ?? ""
  if (!project?.isArchived) {
    toast.error(t("followRemoved", { name }))
    return
  }
  toast.error(t("followArchived", { name }), {
    action: {
      label: t("followArchivedManage"),
      onClick: () => requestWorkspaceDialog("manage", { workspaceId: projectId }),
    },
  })
}

/**
 * Follow `session` into its workspace and guild, focus it through `select`,
 * and ask the conversation list to show its row. `session` may be unknown
 * (the row could not be read): the id is still focused, with nothing to
 * follow. `false` when its workspace cannot be opened
 * ({@link followSessionWorkspace}): nothing was focused, so there is nothing to
 * route to either.
 */
export function focusSession(
  session: Pick<ChatSession, "projectId" | "kind" | "teamId"> | undefined,
  id: string,
  select: (id: string) => void
): boolean {
  if (!followSessionWorkspace(session)) return false
  if (session) useUIStore.getState().setSelectedGuild(guildFromSession(session))
  select(id)
  useUIStore.getState().requestConversationReveal(id)
  return true
}

/**
 * {@link focusSession} for a caller that only holds the id: reads the row
 * first (a missing or unreadable row still focuses the id) and focuses it in
 * the chat store.
 */
export async function focusSessionInItsWorkspace(sessionId: string): Promise<boolean> {
  const [{ useChatStore }, { getSession }] = await Promise.all([
    import("@/stores/chat"),
    import("@/lib/db/sessions"),
  ])
  const session = await getSession(sessionId).catch(() => undefined)
  return focusSession(session ?? undefined, sessionId, (id) =>
    useChatStore.getState().setActiveSession(id)
  )
}

/** The route the chat pane lives on, in every shell. */
export const CHAT_ROUTE = "/"

/** Whether `pathname` is already the chat pane's route. */
export function isOnChatRoute(pathname: string | null | undefined): boolean {
  return (pathname ?? CHAT_ROUTE) === CHAT_ROUTE
}
