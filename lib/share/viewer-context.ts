// Does the app serve this origin, or is this the public share host?
//
// The share viewer renders on two routes (ADR-0037, "View and import split"):
// `/share/view`, a public document every minted link points at, and
// `/share/import`, the app's copy inside the runtime. The whole static export
// is deployed to the share host (`cognia-services/services/share-server/pages/README.md`),
// so the public route also renders wherever the app runs: a self-hosted
// deployment, a development server, a native shell. There it links to the
// app's copy, where a reader with a library can import what the link carries.
//
// Two kinds offer to WRITE: `template-definition` and `chat-template` can be
// added to the reader's own library. That action only means anything where
// there IS a library, and offering it to an anonymous visitor invites them to
// install something into a browser profile they will never open again. So the
// offer is gated on this question, and the answer defaults to "no".
//
// The rule has two halves, and the second is the one that carries it:
//
//   1. A native shell (Tauri desktop, Capacitor mobile) is always the app. The
//      public deployment is a web page and cannot be either.
//   2. On the web, the page is the public viewer exactly when it is served FROM
//      the share endpoint the app would publish to. A self-hosted or
//      development app on any other origin is the app.
//
// Deliberately not `isTauri()` alone: the browser is a first-class shell here
// (`pnpm dev`, a self-hosted deployment), and gating on the native marker would
// tell every web user their own library does not exist.

/**
 * The app's copy of the viewer, where an open account can import what a link
 * carries (ADR-0037; plan docs/plans/2026-12-03-frontend-route-entry-split.md,
 * Q1). `/share/view` is a public document that never loads the application
 * runtime, so where the app serves the same origin it links here with a
 * build-time endpoint marker. Minted links keep pointing at the
 * public viewer (`${base}/share/view?c=…#k=…`).
 */
export const SHARE_IMPORT_ROUTE = "/share/import"

/**
 * Whether `pathname` is the import route, in every spelling a static host can
 * serve it under.
 *
 * The cloud sign-in and onboarding gates ask this before navigating: a
 * redirect would leave the page and drop the `#k=` key with it. Unlocking or
 * creating an account happens in place, so the account gate needs no
 * exception.
 */
export function isShareImportRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false
  return (
    pathname === SHARE_IMPORT_ROUTE ||
    pathname === `${SHARE_IMPORT_ROUTE}/` ||
    pathname === `${SHARE_IMPORT_ROUTE}.html`
  )
}

/** The import route for the link this page was opened with (`?c=…#k=…`). */
export function shareImportHref(search: string, hash: string): string {
  const code = new URLSearchParams(search).get("c")
  if (!code || !hash) return SHARE_IMPORT_ROUTE
  const params = new URLSearchParams({ c: code, source: "public" })
  return `${SHARE_IMPORT_ROUTE}?${params}${hash}`
}

export function isPublicShareHandoff(search: string): boolean {
  return new URLSearchParams(search).get("source") === "public"
}

/** Everything the decision needs, so it can be made without touching globals. */
export interface ShareViewerHost {
  /** The origin this page is served from, for example `https://share.cognia.cn`. */
  origin: string
  /** The share endpoint the app publishes to (`resolveShareEndpoint().baseUrl`). */
  shareBaseUrl: string
  /** True inside Tauri or a native Capacitor shell. */
  nativeShell: boolean
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/**
 * Whether the viewer is running inside the app rather than on the public host.
 *
 * Fails closed: an origin that cannot be parsed, or an empty one, reads as the
 * public host, so the write action is hidden rather than offered on a page
 * whose provenance could not be established.
 */
export function shareViewerRunsInApp(host: ShareViewerHost): boolean {
  if (host.nativeShell) return true
  const pageOrigin = originOf(host.origin)
  if (!pageOrigin) return false
  const shareOrigin = originOf(host.shareBaseUrl)
  if (!shareOrigin) return true
  return pageOrigin !== shareOrigin
}

/**
 * Resolve the question against the live runtime.
 *
 * Imported lazily by the viewer route so `lib/share/config` (which reaches for
 * Dexie settings and the keyring) is not pulled into `payload-view.tsx`, which
 * also renders inside the owner's preview dialog.
 */
export async function resolveShareViewerRunsInApp(shareBaseUrl?: string): Promise<boolean> {
  const { detectPlatform } = await import("@/lib/platform/detect")
  const platform = detectPlatform()
  if (shareBaseUrl === undefined) {
    const { resolveShareEndpoint } = await import("./config")
    shareBaseUrl = (await resolveShareEndpoint()).baseUrl
  }
  return shareViewerRunsInApp({
    origin: typeof window === "undefined" ? "" : window.location.origin,
    shareBaseUrl,
    nativeShell: platform === "tauri" || platform === "mobile",
  })
}
