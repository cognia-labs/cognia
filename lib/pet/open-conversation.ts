// Opening the pet conversation (ADR-0273 §1, §2) in the main window's chat,
// where it is pinned at the top of the sidebar: the ⌘K command "Talk to the
// pet", Settings → Pet, and the pet card's "Open in main window". The figure
// itself opens the pet card instead (`lib/pet/card/window.ts`). With no pet
// picked yet, the person lands on Settings → Pet's first pane, which asks them
// to pick an existing agent or create one from the pet template.
//
// Callers without the app router (the command registry, the card host) fire
// `requestPetConversation`; `PetMount` takes the request in the main window
// and runs `openPetConversation` with its router.

import type { EnsurePetConversationResult } from "./conversation"
import { petSettingsHref } from "./settings-panes"

/** The window event that asks the main window to open the pet conversation. */
export const PET_CONVERSATION_REQUEST_EVENT = "cognia:pet-conversation:request"

/** Ask the main window to open the pet conversation. False where there is no window. */
export function requestPetConversation(): boolean {
  if (typeof window === "undefined") return false
  window.dispatchEvent(new CustomEvent(PET_CONVERSATION_REQUEST_EVENT))
  return true
}

/** Subscribe the main window. Returns the unsubscribe. */
export function onPetConversationRequest(handler: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const listener = () => handler()
  window.addEventListener(PET_CONVERSATION_REQUEST_EVENT, listener)
  return () => window.removeEventListener(PET_CONVERSATION_REQUEST_EVENT, listener)
}

export interface OpenPetConversationDeps {
  /** Route the main window (the app router's `push`). */
  navigate: (href: string) => void
  /** Bring a hidden or minimised main window forward (desktop only). */
  showMainWindow?: () => unknown
  ensure?: () => Promise<EnsurePetConversationResult>
  /** Follow the conversation into its workspace and focus it. */
  focus?: (conversationId: string) => Promise<boolean>
}

/** Where the open landed: the conversation, or the pick on Settings → Pet. */
export type OpenPetConversationOutcome = "conversation" | "pick"

/**
 * Bring the pet conversation on screen, creating it when the pet has none.
 * Rejects when the conversation cannot be created; the caller tells the person.
 */
export async function openPetConversation(
  deps: OpenPetConversationDeps
): Promise<OpenPetConversationOutcome> {
  void deps.showMainWindow?.()
  const ensure =
    deps.ensure ?? (async () => (await import("./conversation")).ensurePetConversation())
  const result = await ensure()
  if (result.status === "no-pet") {
    deps.navigate(petSettingsHref("pet"))
    return "pick"
  }
  const { CHAT_ROUTE, focusSessionInItsWorkspace } = await import("@/lib/chat/focus-session")
  const opened = await (deps.focus ?? focusSessionInItsWorkspace)(result.conversationId)
  if (opened) deps.navigate(CHAT_ROUTE)
  return "conversation"
}
