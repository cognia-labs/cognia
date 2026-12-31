/**
 * Where the next conversation of a workspace runs, as picked on the welcome's
 * context bar and not sent yet. Outside the hook that shows it
 * (`useNewChatExecution`), because a live voice call that starts on the welcome
 * makes its conversation from the shell, after the welcome may be gone.
 *
 * Kept in memory only, and only while a welcome can show it.
 */

import { create } from "zustand"

import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { NewChatExecutionSelection } from "@/components/chat/new-chat-execution-picker"

interface NewChatExecutionState {
  pick: { projectId: string; value: NewChatExecutionSelection } | null
  setPick: (pick: NewChatExecutionState["pick"]) => void
}

export const useNewChatExecutionStore = create<NewChatExecutionState>((set) => ({
  pick: null,
  setPick: (pick) => set({ pick }),
}))

/**
 * The pick as it counts for `project`, or null without one. A pick is about one
 * workspace: carrying it into another would run a conversation where nobody
 * chose to.
 */
export function newChatExecutionPickFor(
  project: Pick<Project, "id" | "roots"> | null | undefined,
  pick = useNewChatExecutionStore.getState().pick
): NewChatExecutionSelection | null {
  if (!project || pick?.projectId !== project.id) return null
  const { rootId, checkoutBranch: _branch, ...rest } = pick.value
  if (!rootId || project.roots.some((root) => root.id === rootId)) return pick.value
  // The picked folder left the workspace. The bar shows the primary one in its
  // place, as if picked, so that is what the send has to name; a branch of the
  // other folder means nothing in it.
  return rest
}
