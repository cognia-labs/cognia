/**
 * Whether this build and this machine offer Artifact Apps (ADR-0261 §6, plan
 * "放量和回退").
 *
 * The command implementations live in cognia-artifact-apps. Desktop builds
 * without their IPC registrations must stay dormant even with a release flag.
 * Cleanup remains available for installs made by an earlier build.
 */
import { isTauri } from "@/lib/platform/detect"
import { detectOsFamily, type OsFamily } from "@/lib/platform/os"
import { isLocalOnlyCommand } from "@/lib/tauri/command-descriptors"

// The companion manifest is checked against the desktop handler list. Only
// client commands can operate on the local machine's OS entries.
export const artifactAppEntryCommands = {
  create: "artifact_app_entry_create",
  remove: "artifact_app_entry_remove",
  status: "artifact_app_entry_status",
  close: "artifact_app_window_close",
} as const

export function hasArtifactAppEntryCommands(): boolean {
  return Object.values(artifactAppEntryCommands).every(isLocalOnlyCommand)
}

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
 * - `build`: the build flag is off or a required command is absent.
 * - `platform`: not the desktop shell, or a platform apps never reach.
 * - `platform-pending`: Windows, until its own flag says its adapter passed.
 */
export type ArtifactAppsUnavailableReason = "build" | "platform" | "platform-pending"

/**
 * Evaluate release flags and platform policy. The runtime check below also
 * requires the desktop command contract, even in development builds.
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
  const reason = artifactAppsUnavailableReason(detectOsFamily())
  if (reason) return reason
  return hasArtifactAppEntryCommands() ? null : "build"
}
