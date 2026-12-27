/**
 * Where text from the selection toolbar lands in the app.
 *
 * It goes into the draft the user is working on. Without a usable conversation
 * that is the new-chat page, whose team, character and model choices stay as
 * they are: nothing is created until the user sends the draft.
 */

import {
  composerDestinationSession,
  resolveComposerDestination,
} from "@/lib/chat/composer-destinations"
import { guildFromSession } from "@/lib/chat/session-guild"
import { HOME_COMPOSER_DRAFT_KEY } from "@/lib/db/chat-drafts"
import { getSession } from "@/lib/db/sessions"
import { useChatStore } from "@/stores/chat"
import {
  useComposerIntentStore,
  type PendingComposerIntent,
} from "@/stores/chat/composer-intent-store"
import { useSessionStore } from "@/stores/chat/session-store"
import { useUIStore } from "@/stores/ui"

type SessionRecord =
  | NonNullable<Awaited<ReturnType<typeof getSession>>>
  | ReturnType<typeof useSessionStore.getState>["sessions"][number]

export interface ChatDraftTarget {
  /** The conversation to draft in, or null for the new-chat page. */
  session: SessionRecord | null
  /** The draft that was in front when the target was chosen. */
  chosenFrom: string | null
}

/** The conversation the user is drafting in right now, or null on the new-chat page. */
function currentDraftSession(): string | null {
  const composer = resolveComposerDestination()
  return composer ? composerDestinationSession(composer) : useChatStore.getState().activeSessionId
}

/**
 * Choose the draft for this handoff. Rejects when the conversation cannot be
 * looked up: that is not the same as it being gone, and writing to it blindly
 * could leave the text where no composer ever shows it.
 */
export async function chooseChatDraft(): Promise<ChatDraftTarget> {
  const chosenFrom = currentDraftSession()
  if (chosenFrom === null) return { session: null, chosenFrom }
  const session =
    useSessionStore.getState().sessions.find((entry) => entry.id === chosenFrom) ??
    (await getSession(chosenFrom))
  // A sub-agent's thread and one another device holds have no composer.
  const writable = session && session.kind !== "subagent" && !session.handoffLock
  return { session: writable ? session : null, chosenFrom }
}

/** Put the target's conversation, or the new-chat page, in front. */
export function openChatDraft({ session }: Pick<ChatDraftTarget, "session">): void {
  const ui = useUIStore.getState()
  if (!session) {
    // Asked for even when no conversation is open, so the chat page shows the
    // new-chat composer instead of picking the latest conversation.
    const chatting = ui.selectedGuild.kind === "dm" || ui.selectedGuild.kind === "team"
    ui.requestChatHome(chatting ? undefined : { kind: "dm" })
    return
  }
  useChatStore.getState().setActiveSession(session.id)
  const guild = guildFromSession(session)
  const current = ui.selectedGuild
  const matches =
    current.kind === guild.kind &&
    (current.kind !== "team" || (guild.kind === "team" && current.teamId === guild.teamId))
  if (!matches) ui.setSelectedGuild(guild)
}

/**
 * Add `intent` to the target's draft. Opens it too, unless the user moved to
 * another conversation while the handoff was on its way: then the draft waits
 * where it was meant to go and `opened` is false.
 */
export function deliverToChatDraft(
  target: ChatDraftTarget,
  intent: PendingComposerIntent
): { opened: boolean } {
  const opened = currentDraftSession() === target.chosenFrom
  useComposerIntentStore.getState().stage(target.session?.id ?? HOME_COMPOSER_DRAFT_KEY, intent)
  if (opened) openChatDraft(target)
  return { opened }
}
