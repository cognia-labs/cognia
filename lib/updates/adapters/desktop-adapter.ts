"use client"

/**
 * Desktop app updates.
 *
 * Discovery prefers the signed catalog (which carries criticality, rollout and
 * release notes) and falls back to the Tauri updater endpoint so the app still
 * self-updates when the control plane is unreachable.
 *
 * macOS deliberately does NOT install in place. The upstream in-app
 * replacement path has open cross-volume, permission-denied and interrupted
 * rename failures, and a half-replaced app bundle is unrecoverable without a
 * reinstall. Until those are fixed and fault-injected, macOS hands off to the
 * signed, notarized DMG. That is a smaller promise, honestly kept.
 */

import type { UpdateCandidate } from "@cognia/agent-config-types"

import { APP_VERSION } from "@/lib/app-version"
import { detectOsFamily, type OsFamily } from "@/lib/platform/os"
import { isTauri } from "@/lib/tauri"
import { askAboutProcessesAtQuit } from "@/lib/tauri/process-handover"

import type {
  UpdateAdapter,
  UpdateApplyContext,
  UpdateApplyResult,
  UpdateCheckContext,
} from "../adapter"
import {
  bestCatalogEntry,
  candidateFromEntry,
  isCatalogReleaseExcluded,
  resolveDesktopReleaseNotes,
  type LookupOptions,
} from "../catalog-lookup"

export const DESKTOP_ASSET_ID = "app"

export interface DesktopAdapterDeps {
  isTauri?: () => boolean
  osFamily?: () => OsFamily
  appVersion?: string
  checkForUpdate?: typeof import("@/lib/tauri/updater").checkForUpdate
  downloadAndInstallUpdate?: typeof import("@/lib/tauri/updater").downloadAndInstallUpdate
  downloadUpdate?: typeof import("@/lib/tauri/updater").downloadUpdate
  installUpdate?: typeof import("@/lib/tauri/updater").installUpdate
  relaunchApp?: typeof import("@/lib/tauri/updater").relaunchApp
  openExternal?: (url: string) => Promise<void>
  askAboutProcessesAtQuit?: () => Promise<void>
  /** Platform triple used to filter catalog entries. */
  target?: string
}

/** Coarse platform triple matching the catalog's `target` field. */
export function desktopTarget(os: OsFamily): string {
  switch (os) {
    case "macos":
      return "darwin"
    case "windows":
      return "windows"
    case "linux":
      return "linux"
    default:
      return "unknown"
  }
}

/** Only these desktop platforms use the native in-place installer. */
export function desktopInstallsInPlace(os: OsFamily): boolean {
  return os === "windows" || os === "linux"
}

export function createDesktopAdapter(deps: DesktopAdapterDeps = {}): UpdateAdapter {
  const tauri = deps.isTauri ?? isTauri
  const os = () => deps.osFamily?.() ?? detectOsFamily()
  const appVersion = deps.appVersion ?? APP_VERSION

  // Bind each checked target version to the reviewed policy & artifact identity (HU-06).
  const checkedBindings = new Map<
    string,
    {
      expectedPolicy: {
        channel: UpdateCheckContext["channel"]
        rolloutBucket: number
        manual: boolean
      }
      expectedSignature?: string
      expectedUrl?: string
    }
  >()

  return {
    kind: "desktop",
    executor: "tauri",
    isSupported: () => tauri(),

    async check(context: UpdateCheckContext): Promise<UpdateCandidate[]> {
      const family = os()
      const options: LookupOptions = {
        kind: "desktop",
        assetId: DESKTOP_ASSET_ID,
        executor: "tauri",
        currentVersion: appVersion,
        channel: context.channel,
        target: deps.target ?? desktopTarget(family),
        appVersion,
      }
      const catalogEntry = bestCatalogEntry(context.catalog, options)
      if (catalogEntry) {
        const fromCatalog = candidateFromEntry(catalogEntry, options)
        checkedBindings.set(fromCatalog.targetVersion, {
          expectedPolicy: {
            channel: fromCatalog.channel,
            rolloutBucket: context.rolloutBucket,
            manual: context.manual,
          },
          ...(catalogEntry.signature ? { expectedSignature: catalogEntry.signature } : {}),
          ...(catalogEntry.url ? { expectedUrl: catalogEntry.url } : {}),
        })
        return [withMacHandoff(fromCatalog, family)]
      }

      // The control plane had nothing for us. Ask the Tauri endpoint directly
      // so a working release feed keeps the desktop updatable on its own.
      const check = deps.checkForUpdate ?? (await import("@/lib/tauri/updater")).checkForUpdate
      const update = await check({
        channel: context.channel,
        rolloutBucket: context.rolloutBucket,
        manual: context.manual,
      })
      if (!update) return []
      if (
        (context.catalogStatus === "ok" ||
          (context.catalogStatus === undefined && context.catalog !== null)) &&
        isCatalogReleaseExcluded(context.catalog, options, update.version)
      )
        return []
      checkedBindings.set(update.version, {
        expectedPolicy: {
          channel: context.channel,
          rolloutBucket: context.rolloutBucket,
          manual: context.manual,
        },
        ...(update.signature ? { expectedSignature: update.signature } : {}),
        ...(update.downloadUrl ? { expectedUrl: update.downloadUrl } : {}),
      })
      const candidate: UpdateCandidate = {
        assetId: DESKTOP_ASSET_ID,
        kind: "desktop",
        executor: "tauri",
        currentVersion: appVersion,
        targetVersion: update.version,
        channel: context.channel,
        criticality: "routine",
        releaseNotes: resolveDesktopReleaseNotes(undefined, update.body),
        releasedAt: update.date,
        source: "tauri-endpoint",
        // The native updater verifies package bytes when they are downloaded.
        provenance: "verified",
      }
      return [withMacHandoff(candidate, family)]
    },

    async apply(
      candidate: UpdateCandidate,
      context: UpdateApplyContext
    ): Promise<UpdateApplyResult> {
      if (
        context.downloadOnly &&
        (candidate.action === "open-store" || !desktopInstallsInPlace(os()))
      ) {
        return { state: "awaiting-consent" }
      }
      if (!context.consented && !context.downloadOnly) return { state: "awaiting-consent" }
      if (candidate.action === "open-store") {
        const url = candidate.externalUrl
        if (!url) {
          return {
            state: "failed",
            failure: {
              kind: "unsupported",
              code: "no_download_url",
              recoveryActionKey: "openReleasePage",
            },
          }
        }
        const open = deps.openExternal ?? (await import("@/lib/tauri/opener")).openExternal
        await open(url)
        await (deps.askAboutProcessesAtQuit ?? askAboutProcessesAtQuit)()
        return { state: "awaiting-store", externalUrl: url }
      }

      if (!context.downloadOnly) {
        await import("../desktop-readiness")
          .then((m) => m.ensureDesktopReadinessGuard())
          .catch(() => undefined)
      }
      const mod = await import("@/lib/tauri/updater")
      const downloadAndInstall = deps.downloadAndInstallUpdate ?? mod.downloadAndInstallUpdate
      const download = deps.downloadUpdate ?? mod.downloadUpdate
      const binding = checkedBindings.get(candidate.targetVersion)
      const options = {
        expectedVersion: candidate.targetVersion,
        ...(binding ?? {}),
        ...(context.confirmedActiveWork
          ? { confirmedActiveWork: context.confirmedActiveWork }
          : {}),
      }
      let result
      try {
        result = context.downloadOnly
          ? await download((p) => context.onProgress?.(p.downloaded, p.total), options)
          : await downloadAndInstall((p) => context.onProgress?.(p.downloaded, p.total), options)
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "active_work_in_progress"
        ) {
          return {
            state: "failed",
            failure: {
              kind: "unknown",
              code: "active_work_in_progress",
              recoveryActionKey: "retry",
            },
          }
        }
        if (!mod.isUpdateErrorPhase(error, "relaunch")) throw error
        return {
          state: "awaiting-restart",
          failure: { kind: "unknown", code: "relaunch", recoveryActionKey: "retry" },
        }
      }
      if (result === "noLongerAvailable") return { state: "current" }
      if (result === "versionMismatch") {
        return {
          state: "failed",
          failure: { kind: "unknown", code: "candidate_changed", recoveryActionKey: "retry" },
        }
      }
      if (result === "web") {
        return { state: "failed", failure: { kind: "unsupported", code: "not_desktop" } }
      }
      return { state: context.downloadOnly ? "awaiting-consent" : "awaiting-restart" }
    },

    async restart(options): Promise<void> {
      await import("../desktop-readiness")
        .then((m) => m.ensureDesktopReadinessGuard())
        .catch(() => undefined)
      const relaunch = deps.relaunchApp ?? (await import("@/lib/tauri/updater")).relaunchApp
      await relaunch(options)
    },
  }
}

/** On macOS, turn an in-app install into an explicit signed-DMG handoff. */
function withMacHandoff(candidate: UpdateCandidate, os: OsFamily): UpdateCandidate {
  if (os !== "macos") return candidate
  return {
    ...candidate,
    action: "open-store",
    externalUrl: candidate.externalUrl ?? macReleaseUrl(candidate.targetVersion),
  }
}

/** Signed, notarized DMG for a version, on the public release page. */
export function macReleaseUrl(version: string): string {
  const tag = version.startsWith("v") ? version : `v${version}`
  return `https://github.com/cognia-labs/cognia/releases/tag/${encodeURIComponent(tag)}`
}
