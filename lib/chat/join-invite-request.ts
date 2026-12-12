/**
 * Ask the shell to open "Join conversation by invitation…" (ADR-0270 §5).
 *
 * Joining a shared conversation lost its place beside New conversation: the
 * sidebar keeps one door for starting a conversation, and joining one is a
 * ⌘K action and a File menu item. Neither of those can mount the dialog — the
 * palette closes before it runs an action, and a menu item is not a React
 * tree — so they dispatch this request and the shell's always-mounted
 * `JoinInviteHost` (`components/chat/join-invite-host.tsx`) answers it. A DOM
 * event on `window`, like `lib/workspace/workspace-dialog-request.ts`: no
 * store, and no import from the callers into the collaboration code.
 */

export const JOIN_INVITE_REQUEST_EVENT = "cognia:join-invite:request"

export function requestJoinInvite(): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new Event(JOIN_INVITE_REQUEST_EVENT))
}

/** Subscribe the host. Returns the unsubscribe. */
export function onJoinInviteRequest(handler: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  window.addEventListener(JOIN_INVITE_REQUEST_EVENT, handler)
  return () => window.removeEventListener(JOIN_INVITE_REQUEST_EVENT, handler)
}
