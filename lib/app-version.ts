/**
 * Single source of truth for the running app version.
 *
 * Next.js inlines this constant at build time via the `process.env`-based
 * version bridge below; in test / dev mode it falls back to the package.json
 * default that ships in the source tree. Importing the constant is preferred
 * over reading `process.env` directly so consumers don't need to defend
 * against `undefined` on every call site.
 */

import pkg from "../package.json" with { type: "json" }

export const APP_VERSION: string = pkg.version as string

/** The `<meta name>` the root layout writes the build identity under. */
export const BUILD_IDENTITY_META = "cognia-build"

/**
 * Which build an export is, written into every exported page as
 * `<meta name="cognia-build">` (app/layout.tsx) by the same compile that
 * produced the page. Tools that read an export — the Tauri packaging check,
 * the CI bundle report — take the identity from the pages themselves, so a
 * measurement can never be filed under a build it did not come from.
 */
export interface BuildIdentity {
  version: string
  /** The commit the export was compiled from, when the build could see one. */
  commit: string | null
  builtAt: string | null
  /** `web` is the export browsers and Tauri share; `mobile` is Capacitor's. */
  variant: "web" | "mobile"
  /** An E2E export carries test bridges and must never ship. */
  e2e: boolean
  /** True for the Compose web image (`NEXT_PUBLIC_COGNIA_SAME_ORIGIN_HOST=1`). */
  sameOriginHost: boolean
}

export const BUILD_IDENTITY: BuildIdentity = {
  version: APP_VERSION,
  commit: process.env.NEXT_PUBLIC_GIT_COMMIT || null,
  builtAt: process.env.NEXT_PUBLIC_BUILD_TIME || null,
  variant: process.env.NEXT_PUBLIC_PLATFORM === "mobile" ? "mobile" : "web",
  e2e: process.env.NEXT_PUBLIC_E2E === "1",
  sameOriginHost: process.env.NEXT_PUBLIC_COGNIA_SAME_ORIGIN_HOST === "1",
}
