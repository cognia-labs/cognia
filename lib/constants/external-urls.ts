/**
 * Single source of truth for the outbound URLs the app links to.
 *
 * These were previously hand-declared per call site (the docs link lived
 * as a local const in `app/(app)/me/help/page.tsx`). Centralising them keeps the
 * mobile help row, the About page resources card, the pair-page
 * troubleshooting helper, and any future surface pointing at the same place.
 */

/** Public Fumadocs documentation site. */
export const DOCS_URL = "https://docs.cognia.app"

/**
 * Public product website (cognia-labs/cognia-website). A build that publishes
 * the viewer for a different site names it with `NEXT_PUBLIC_WEB_SITE_URL`.
 */
export const WEBSITE_URL = process.env.NEXT_PUBLIC_WEB_SITE_URL || "https://cognia.cn"

/** Public source repository (matches `src-tauri/Cargo.toml` `repository`). */
export const GITHUB_URL = "https://github.com/cognia-labs/cognia"

/** Issue tracker — used by the About "Report an issue" link. */
export const ISSUES_URL = `${GITHUB_URL}/issues`

/** GitHub Releases — tag archives and platform installers. */
export const RELEASES_URL = `${GITHUB_URL}/releases`

/** Full public changelog on the product website (with localized routes). */
export const CHANGELOG_URL = `${WEBSITE_URL}/changelog`

/** Locale-aware public changelog URL on the product website (A02). */
export function websiteChangelogUrl(locale?: string): string {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh")
  return isZh ? `${WEBSITE_URL}/zh/changelog` : CHANGELOG_URL
}

/** Deep link to one release's curated notes on the product website (A02, A07). */
export function releaseChangelogUrl(version: string, locale?: string): string {
  const clean = version.trim()
  const tag = clean.startsWith("v") ? clean : `v${clean}`
  return `${websiteChangelogUrl(locale)}/${encodeURIComponent(tag)}`
}

/** Direct GitHub Release tag URL for one version. */
export function releaseTagUrl(version: string): string {
  const clean = version.trim()
  const tag = clean.startsWith("v") ? clean : `v${clean}`
  return `${RELEASES_URL}/tag/${encodeURIComponent(tag)}`
}

/**
 * Repository licence page. The repo currently has no root `LICENSE` file, so
 * this deep-links to where it will live; see `LICENSE_NAME` in
 * `lib/app-metadata.ts` for the displayed licence label.
 */
export const LICENSE_URL = `${GITHUB_URL}/blob/master/LICENSE`

/** Community / discussions hub. */
export const COMMUNITY_URL = `${GITHUB_URL}/discussions`

/** Privacy policy (hosted on the docs site). */
export const PRIVACY_URL = `${DOCS_URL}/en/docs/privacy`

/** Terms of service (hosted on the docs site). */
export const TERMS_URL = `${DOCS_URL}/en/docs/terms`

/**
 * Deep link to the "connect your phone to the desktop" guide. Used by the
 * mobile pair flow's troubleshooting helper. The `/docs` segment + locale
 * are resolved by the docs site router; the getting-started page documents
 * enabling the companion server and same-network requirements.
 */
export const DOCS_COMPANION_SETUP_URL = `${DOCS_URL}/docs/en/getting-started`

/**
 * Public status page for the official hosted relay (`signaling.cognia.cn`).
 * It describes the official service only, never a self-hosted relay; see
 * `lib/status/config.ts` for the API base and self-host overrides. Defined by
 * the status contract, which the status service shares.
 */
export { STATUS_PAGE_URL } from "@cognia/status-contract/config"
