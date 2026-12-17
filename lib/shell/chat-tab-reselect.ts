/**
 * The phone's Chat tab was tapped while its own page was already on screen
 * (ADR-0270 §12).
 *
 * The tab bar is mounted by the shell wrapper, the conversation drawer by the
 * chat shell inside the page, and neither imports the other. The tab bar only
 * reports the tap; the chat shell decides what it means — with a
 * conversation open it shows the list, on the welcome it does nothing — so
 * the rule lives next to the state it reads. A DOM event on `window`, the same
 * seam as `command-palette-request.ts`: no store, no import cycle.
 */

export const CHAT_TAB_RESELECT_EVENT = "cognia:mobile:chat-tab-reselect"

export function requestChatTabReselect(): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent(CHAT_TAB_RESELECT_EVENT))
}

/** Subscribe the chat shell; returns the unsubscribe. */
export function onChatTabReselect(handler: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const listener = () => handler()
  window.addEventListener(CHAT_TAB_RESELECT_EVENT, listener)
  return () => window.removeEventListener(CHAT_TAB_RESELECT_EVENT, listener)
}
