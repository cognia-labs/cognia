/**
 * Central, framework-agnostic app identity + build/runtime facts used by the
 * About page (`components/settings/about/*`).
 *
 * User-facing copy (taglines, labels) lives in i18n, NOT here — this module
 * only holds non-translated facts (name, copyright holder, version/build
 * identifiers) and the small helpers that read them from the platform.
 *
 * Reuses `APP_VERSION` (lib/app-version.ts) and the platform guards
 * (lib/tauri.ts). Build metadata is injected at build time via
 * `next.config.ts` → `process.env.NEXT_PUBLIC_GIT_COMMIT` / `_BUILD_TIME`.
 */

import pkg from "../package.json" with { type: "json" }

import { APP_VERSION } from "@/lib/app-version"
import { getAppInfo } from "@/lib/capacitor/app"
import { isCapacitor, isTauri } from "@/lib/tauri"

export { APP_VERSION }

/** Product name. Mirrors `src-tauri/tauri.conf.json` `productName`. */
export const APP_NAME = "Cognia"

/** Direct runtime requirements as declared by this app, not resolved installed versions. */
export const APP_RUNTIME_DEPENDENCIES: ReadonlyArray<{ name: string; requirement: string }> =
  Object.entries(pkg.dependencies)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, requirement]) => ({ name, requirement }))

/** Rust Cargo workspace members injected at build time from root `Cargo.toml`. */
export function getWorkspaceCrates(
  raw: string | undefined = process.env.NEXT_PUBLIC_RUST_WORKSPACE_CRATES
): ReadonlyArray<string> {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .sort((left, right) => left.localeCompare(right))
  } catch {
    return []
  }
}

export const APP_WORKSPACE_CRATES: ReadonlyArray<string> = getWorkspaceCrates()

/** Copyright holder + the year the project started (for the legal line). */
export const COPYRIGHT_HOLDER = "AstroAir"
export const COPYRIGHT_START_YEAR = 2025

/**
 * Displayed licence label. Mirrors the repository root `LICENSE` file
 * (GNU Affero General Public License v3.0).
 */
export const LICENSE_NAME: string | null = "AGPL-3.0"

export type ReleaseChannel = "stable" | "rc" | "beta" | "alpha" | "dev"

/**
 * Derive the release channel from the semver prerelease tag of a version.
 * `1.2.3` → stable, `1.2.3-beta.1` → beta, `0.0.0` → dev.
 */
export function getReleaseChannel(version: string = APP_VERSION): ReleaseChannel {
  if (version === "0.0.0") return "dev"
  const pre = version.split("-")[1]?.toLowerCase() ?? ""
  if (pre.startsWith("rc")) return "rc"
  if (pre.startsWith("beta")) return "beta"
  if (pre.startsWith("alpha")) return "alpha"
  return "stable"
}

export interface BuildInfo {
  /** Short git commit hash, or `""` when built without git (tarball/CI). */
  commit: string
  /** ISO-8601 build timestamp, or `""` when not injected. */
  buildTime: string
}

/** Build-time identifiers injected by `next.config.ts`. */
export function getBuildInfo(): BuildInfo {
  return {
    commit: process.env.NEXT_PUBLIC_GIT_COMMIT ?? "",
    buildTime: process.env.NEXT_PUBLIC_BUILD_TIME ?? "",
  }
}

export interface RuntimeVersions {
  /** Tauri core version (desktop only), else `null`. */
  tauri: string | null
  /** React runtime version. */
  react: string
  /** Web engine + version parsed from the user agent, else `null`. */
  engine: string | null
}

/** Parse the rendering engine + version from a user-agent string. */
export function parseEngine(userAgent: string | undefined): string | null {
  if (!userAgent) return null
  const chromium = userAgent.match(/Chrome\/(\d+(?:\.\d+)*)/)
  if (chromium) return `Chromium ${chromium[1]}`
  const webkit = userAgent.match(/AppleWebKit\/(\d+(?:\.\d+)*)/)
  if (webkit) return `WebKit ${webkit[1]}`
  return null
}

/** Collect the runtime versions shown in the version/build card. */
export async function getRuntimeVersions(): Promise<RuntimeVersions> {
  let tauri: string | null = null
  if (isTauri()) {
    try {
      const { getTauriVersion } = await import("@tauri-apps/api/app")
      tauri = await getTauriVersion()
    } catch {
      tauri = null
    }
  }
  const engine = typeof navigator !== "undefined" ? parseEngine(navigator.userAgent) : null
  let react: string = pkg.dependencies.react ?? "unknown"
  try {
    const mod = await import("react")
    if (typeof mod.version === "string" && mod.version.length > 0) react = mod.version
  } catch {
    // Headless bundles may omit React; fall back to declared dependency spec.
  }
  return { tauri, react, engine }
}

/**
 * Resolve the display app name — the Tauri runtime name when available,
 * else the static {@link APP_NAME}.
 */
export async function getAppName(): Promise<string> {
  if (isTauri()) {
    try {
      const { getName } = await import("@tauri-apps/api/app")
      return await getName()
    } catch {
      return APP_NAME
    }
  }
  return APP_NAME
}

/**
 * Native build number from `@capacitor/app` (Capacitor shell only). Returns
 * `null` on web/Tauri or when the plugin is unavailable. Delegates to
 * `lib/capacitor/app.ts#getAppInfo`, which reads through
 * `window.Capacitor.Plugins.App` (bare dynamic imports fail inside static
 * export WebViews).
 */
export async function getNativeBuildNumber(
  loader?: () => Promise<string | null>
): Promise<string | null> {
  if (loader) return loader()
  if (!isCapacitor()) return null
  try {
    const out = await getAppInfo()
    return out.kind === "ok" && out.value.build ? out.value.build : null
  } catch {
    return null
  }
}
