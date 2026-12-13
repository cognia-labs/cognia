/**
 * Whether this build and this machine offer Artifact Apps (ADR-0261 §6, plan
 * "放量和回退").
 *
 * DORMANT IN EVERY BUILD (Rule 7). The desktop half is not built yet: none of
 * the Tauri commands `native.ts` invokes (`artifact_app_entry_create`,
 * `artifact_app_entry_remove`, `artifact_app_entry_status`,
 * `artifact_app_window_close`) exists in `crates/` or `src-tauri/`. So no build
 * offers apps by default, `next dev` included: only an explicit
 * `NEXT_PUBLIC_COGNIA_ARTIFACT_APPS` of `1`/`true`/`on` opens them, and that
 * flag exists for whoever builds the native side, not for anyone shipping.
 * On top of that, each platform opens on its own: macOS is the release gate
 * and opens with the build flag, Windows waits for its own
 * `NEXT_PUBLIC_COGNIA_ARTIFACT_APPS_WINDOWS` until its adapter has passed on
 * real hardware, and every other platform (Linux, web, mobile) is never
 * offered. With the flag off nothing is installable and no OS entry is
 * created; installs made earlier stay protected and removable, the settings
 * section says why they cannot launch, and the artifact panel's App menu
 * offers no install and says the same. `flag.test.ts` pins it.
 */
import { isTauri } from "@/lib/platform/detect"
import { detectOsFamily, type OsFamily } from "@/lib/platform/os"

/**
 * The build flags. There is deliberately no `NODE_ENV` here: a development
 * build is as dormant as a packaged one until the native commands exist.
 */
export interface ArtifactAppsFlagEnv {
  /** `NEXT_PUBLIC_COGNIA_ARTIFACT_APPS`: the release gate, off unless set. */
  flag?: string
  /** `NEXT_PUBLIC_COGNIA_ARTIFACT_APPS_WINDOWS`: Windows' own gate on top. */
  windowsFlag?: string
}

/** Next inlines only literal `process.env.NEXT_PUBLIC_*` reads into the static export. */
function buildEnv(): ArtifactAppsFlagEnv {
  return {
    flag: process.env.NEXT_PUBLIC_COGNIA_ARTIFACT_APPS,
    windowsFlag: process.env.NEXT_PUBLIC_COGNIA_ARTIFACT_APPS_WINDOWS,
  }
}

function parse(value: string | undefined): boolean | undefined {
  const flag = value?.trim().toLowerCase()
  if (flag === "1" || flag === "true" || flag === "on") return true
  if (flag === "0" || flag === "false" || flag === "off") return false
  return undefined
}

/**
 * Why Artifact Apps are not offered here, or `null` when they are.
 *
 * - `build`: the build flag is not set. This is every build today, because
 *   the desktop commands `native.ts` invokes are not built yet (see the module
 *   comment); the UI labels it "not available in this build".
 * - `platform`: not the desktop shell, or a platform apps never reach.
 * - `platform-pending`: Windows, until its own flag says its adapter passed.
 */
export type ArtifactAppsUnavailableReason = "build" | "platform" | "platform-pending"

/**
 * Off unless `env.flag` explicitly turns it on: an unset or unparseable flag
 * is `build` in every build, development included, because the native side
 * does not exist yet.
 */
export function artifactAppsUnavailableReason(
  os: OsFamily,
  env: ArtifactAppsFlagEnv = buildEnv()
): ArtifactAppsUnavailableReason | null {
  if (parse(env.flag) !== true) return "build"
  if (os === "macos") return null
  if (os === "windows") return parse(env.windowsFlag) === true ? null : "platform-pending"
  return "platform"
}

export function artifactAppsEnabled(os: OsFamily, env?: ArtifactAppsFlagEnv): boolean {
  return artifactAppsUnavailableReason(os, env) === null
}

/**
 * The answer for wherever this code runs: only the desktop shell has OS
 * entries and app windows, so a browser on a Mac is `platform` too.
 */
export function currentArtifactAppsUnavailableReason(): ArtifactAppsUnavailableReason | null {
  if (!isTauri()) return "platform"
  return artifactAppsUnavailableReason(detectOsFamily())
}
