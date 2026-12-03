// The share service a build points at, with nothing looked up.
//
// Split from `lib/share/config.ts` on purpose: that module reads the settings
// row and the keyring, and importing it puts the settings database code and
// the native transports into whatever page imports it. The public share
// viewer must not carry either (docs/plans/2026-12-03-frontend-route-entry-split.md),
// and it only ever needs this answer.

export const DEFAULT_SHARE_URL = process.env.NEXT_PUBLIC_SHARE_URL ?? "https://share.cognia.cn"

/** A share base URL with no trailing slash, the form links are minted from. */
export function normalizeShareBaseUrl(url: string): string {
  return url.replace(/\/+$/, "")
}

/**
 * The endpoint for a reader with no open account: the build-time default.
 *
 * The public share viewer (ADR-0037, "The anonymous visitor") reads from
 * here. A visitor has no settings row and no keyring, and asking for either
 * reaches `getDb()`, which with no account selected opens (and so creates)
 * the legacy app database in a stranger's browser. The public deployment is
 * built with `NEXT_PUBLIC_SHARE_URL` naming its own host, so this is the right
 * answer there without a lookup.
 */
export function defaultShareBaseUrl(): string {
  return normalizeShareBaseUrl(DEFAULT_SHARE_URL)
}
