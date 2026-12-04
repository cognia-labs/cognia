/**
 * Every shape an organization or workspace invitation travels in (F41).
 *
 * The invitation dialog mints a web link (`<origin>/invite?token=…`). The
 * phone app cannot claim every deployment's web origin, so the same token also
 * travels as `cognia://invite?token=…` (the `/invite` page's "Open in the app"
 * button) and as whatever the person pastes into the app: the web link, the
 * app link, or the bare token. All of them land on `/invite?token=…`, the one
 * page that keeps the token until there is a session to redeem it with, so
 * signed-in and signed-out people go through the same redemption.
 */

import { isInvitationTokenShaped } from "./pending-invitation"

/** The in-app landing page that keeps the token for the sign-in gate. */
export const INVITE_PATH = "/invite"

/** `/invite?token=…`: where every invitation shape lands. */
export function inviteHref(token: string): string {
  return `${INVITE_PATH}?token=${encodeURIComponent(token.trim())}`
}

/** `cognia://invite?token=…`: the same invitation, handed to the installed app. */
export function inviteAppLink(token: string): string {
  return `cognia://invite?token=${encodeURIComponent(token.trim())}`
}

/**
 * The invitation token in something a person pasted, or `null` when it holds
 * none: a bare token, an `…/invite?token=…` web link on any origin (a
 * self-hosted deployment's included), or a `cognia://invite?token=…` link.
 * Surrounding whitespace is ignored; anything else is not guessed at.
 */
export function invitationTokenFrom(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  if (isInvitationTokenShaped(trimmed)) return trimmed
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  const isAppLink =
    url.protocol === "cognia:" &&
    (url.hostname === "invite" ||
      (url.hostname === "" && url.pathname.replace(/^\/+/, "") === "invite"))
  const isWebLink =
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.pathname.replace(/\/+$/, "").endsWith(INVITE_PATH)
  if (!isAppLink && !isWebLink) return null
  const token = url.searchParams.get("token")?.trim() ?? ""
  return isInvitationTokenShaped(token) ? token : null
}
