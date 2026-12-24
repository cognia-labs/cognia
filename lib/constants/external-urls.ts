/**
 * Single source of truth for the outbound URLs the app links to.
 *
 * These were previously hand-declared per call site (the docs link lived
 * as a local const in `app/(app)/me/help/page.tsx`). Centralising them keeps the
 * mobile help row, the About page resources card, the pair-page
 * troubleshooting helper, and any future surface pointing at the same place.
 */

/** Public Fumadocs documentation site (cognia-labs/cognia-docs). */
export const DOCS_URL = "https://docs.cognia.cn"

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

/** Locale-aware public changelog URL on the product website. */
export function websiteChangelogUrl(locale?: string): string {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh")
  return isZh ? `${WEBSITE_URL}/zh/changelog` : CHANGELOG_URL
}

/** Deep link to one release's curated notes on the product website. */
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
 * Repository licence page (AGPL-3.0 at the repo root on the default `dev` branch).
 */
export const LICENSE_URL = `${GITHUB_URL}/blob/dev/LICENSE`

/** Community / discussions hub. */
export const COMMUNITY_URL = `${GITHUB_URL}/discussions`

/** Locale-aware privacy policy URL (Fumadocs uses explicit `/zh` and `/en` prefixes). */
export function privacyUrl(locale?: string): string {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh")
  return `${DOCS_URL}/${isZh ? "zh" : "en"}/docs/privacy`
}

/** Locale-aware terms of service URL (Fumadocs uses explicit `/zh` and `/en` prefixes). */
export function termsUrl(locale?: string): string {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh")
  return `${DOCS_URL}/${isZh ? "zh" : "en"}/docs/terms`
}

/** Default privacy policy (English fallback for locale-unaware call sites). */
export const PRIVACY_URL = privacyUrl("en")

/** Default terms of service (English fallback for locale-unaware call sites). */
export const TERMS_URL = termsUrl("en")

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
