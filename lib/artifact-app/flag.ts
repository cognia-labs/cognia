/**
 * Whether this build and this machine offer Artifact Apps (ADR-0261 §6, plan
 * "放量和回退").
 *
 * DORMANT BY DEFAULT. A packaged build offers them only when
 * `NEXT_PUBLIC_COGNIA_ARTIFACT_APPS` is `1`/`true`/`on`; `next dev` offers them
 * unless it says `0`/`false`/`off`. On top of that, each platform opens on its
 * own: macOS is the release gate and opens with the build flag, Windows waits
 * for its own `NEXT_PUBLIC_COGNIA_ARTIFACT_APPS_WINDOWS` until its adapter has
 * passed on real hardware, and every other platform (Linux, web, mobile) is
 * never offered. With the flag off nothing is installable and no OS entry is
 * created; installs made earlier stay protected and removable, and the
 * settings section says why they cannot launch. `flag.test.ts` pins this.
 */
import { isTauri } from "@/lib/platform/detect"
import { detectOsFamily, type OsFamily } from "@/lib/platform/os"

export interface ArtifactAppsFlagEnv {
  flag?: string
  windowsFlag?: string
  nodeEnv?: string
}

/** Next inlines only literal `process.env.NEXT_PUBLIC_*` reads into the static export. */
function buildEnv(): ArtifactAppsFlagEnv {
  return {
    flag: process.env.NEXT_PUBLIC_COGNIA_ARTIFACT_APPS,
    windowsFlag: process.env.NEXT_PUBLIC_COGNIA_ARTIFACT_APPS_WINDOWS,
    nodeEnv: process.env.NODE_ENV,
  }
}

function parse(value: string | undefined): boolean | undefined {
  const flag = value?.trim().toLowerCase()
  if (flag === "1" || flag === "true" || flag === "on") return true
  if (flag === "0" || flag === "false" || flag === "off") return false
  return undefined
}

/** Why Artifact Apps are not offered here, or `null` when they are. */
export type ArtifactAppsUnavailableReason = "build" | "platform" | "platform-pending"

export function artifactAppsUnavailableReason(
  os: OsFamily,
  env: ArtifactAppsFlagEnv = buildEnv()
): ArtifactAppsUnavailableReason | null {
  const enabled = parse(env.flag) ?? env.nodeEnv === "development"
  if (!enabled) return "build"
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
