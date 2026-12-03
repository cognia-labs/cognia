/**
 * A public share link the Android app opened through App Links
 * (`open_share_view` in `lib/navigation/cognia-deeplink.ts`).
 *
 * It opens in `/share/import`, the app's own copy of the viewer, and never in
 * the public `/share/view`: that route lives outside the app runtime, so
 * navigating to it would tear the running app down. The copy normally reads
 * shares from the account's share endpoint; a link verified on the build's
 * share host is read from that host instead, so a person who points their
 * own shares at another server can still open an official link. The marker
 * below says which.
 */

/** Query parameter naming where the in-app viewer was opened from. */
export const SHARE_VIEW_SOURCE_PARAM = "source"

/** Its value for a link the app claimed with App Links. */
export const SHARE_VIEW_SOURCE_APP_LINK = "app-link"

/** The in-app viewer for a share link's own query and fragment. */
export function shareViewImportHref(search: string, hash: string): string {
  const query = new URLSearchParams(search.replace(/^\?/, ""))
  query.set(SHARE_VIEW_SOURCE_PARAM, SHARE_VIEW_SOURCE_APP_LINK)
  const fragment = hash && hash !== "#" ? (hash.startsWith("#") ? hash : `#${hash}`) : ""
  return `/share/import?${query.toString()}${fragment}`
}

/** Whether the in-app viewer was opened from an App Link. */
export function isAppLinkShareView(search: string): boolean {
  return (
    new URLSearchParams(search.replace(/^\?/, "")).get(SHARE_VIEW_SOURCE_PARAM) ===
    SHARE_VIEW_SOURCE_APP_LINK
  )
}
