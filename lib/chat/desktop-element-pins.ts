/**
 * The desktop controls a conversation has pinned, for the agent's next read
 * of an application's state (region picker plan §5).
 *
 * A pin rides on the user message that sent it (`metadata.desktopElements`),
 * so it lasts as long as that message: deleting the message or editing it
 * into another branch drops it, and a regenerate keeps it. What counts is the
 * thread the person sees now: one sibling per branch group, the newest
 * {@link MAX_DESKTOP_ELEMENT_PINS} pins.
 *
 * The open conversation's slice is the source while it holds the thread: the
 * send path appends the turn's own message there before the run starts, so a
 * pin is honoured on the turn that sent it even before the row is written.
 * A conversation with no slice in this window (a run started elsewhere in the
 * app) is read from its stored rows instead.
 */

import type { UIMessage } from "ai"

import { visibleThread } from "@/lib/chat/branch-visibility"
import {
  MAX_DESKTOP_ELEMENT_PINS,
  readDesktopElementPins,
  type DesktopElementPin,
} from "@/lib/chat/desktop-element-selection"

/** One conversation's messages and the branch the person has chosen in each group. */
export interface DesktopElementPinThread {
  messages: readonly UIMessage[]
  activeBranchByGroup: Record<string, string>
}

export interface DesktopElementPinSources {
  /** The conversation as this window holds it, or `null` when it holds none of it. */
  live(sessionId: string): DesktopElementPinThread | null
  /** The conversation as stored. */
  stored(sessionId: string): Promise<DesktopElementPinThread>
}

/**
 * The newest pins on a thread's user messages, oldest first: the order the
 * automation worker takes them in when it keeps the newest.
 */
export function latestDesktopElementPins(thread: DesktopElementPinThread): DesktopElementPin[] {
  const visible = visibleThread(thread.messages, thread.activeBranchByGroup)
  const seen = new Set<string>()
  const newestFirst: DesktopElementPin[] = []
  for (let index = visible.length - 1; index >= 0; index -= 1) {
    const message = visible[index]!
    if (message.role !== "user") continue
    const pins = readDesktopElementPins(message.metadata)
    for (let at = pins.length - 1; at >= 0; at -= 1) {
      const pin = pins[at]!
      // A reference sent again (a put-back draft) counts where it was sent last.
      if (seen.has(pin.referenceId)) continue
      seen.add(pin.referenceId)
      newestFirst.push(pin)
      if (newestFirst.length === MAX_DESKTOP_ELEMENT_PINS) return newestFirst.reverse()
    }
  }
  return newestFirst.reverse()
}

async function defaultSources(): Promise<DesktopElementPinSources> {
  const [{ useChatStore }, { listMessages }, { getSession }] = await Promise.all([
    import("@/stores/chat"),
    import("@/lib/db/messages"),
    import("@/lib/db/sessions"),
  ])
  return {
    live: (sessionId) => {
      const slice = useChatStore.getState().sessions[sessionId]
      if (!slice || slice.messagesLoading || slice.messages.length === 0) return null
      return { messages: slice.messages, activeBranchByGroup: slice.activeBranchByGroup }
    },
    stored: async (sessionId) => {
      const [messages, session] = await Promise.all([
        listMessages(sessionId),
        getSession(sessionId),
      ])
      return { messages, activeBranchByGroup: session?.activeBranchByGroup ?? {} }
    },
  }
}

/** The pins of `sessionId`'s visible thread, newest last. */
export async function sessionDesktopElementPins(
  sessionId: string,
  sources?: DesktopElementPinSources
): Promise<DesktopElementPin[]> {
  const from = sources ?? (await defaultSources())
  const thread = from.live(sessionId) ?? (await from.stored(sessionId))
  return latestDesktopElementPins(thread)
}
