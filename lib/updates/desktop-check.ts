"use client"

/**
 * Shared desktop update check policy (HU-10).
 *
 * Ensures About, the system tray, and the command palette apply the exact same
 * signed-catalog lookup, rollout verdict, and revocation exclusion rules as the
 * Update Center's desktop adapter instead of trusting a raw native fallback feed.
 */

import { APP_VERSION } from "@/lib/app-version"
import { detectOsFamily, type OsFamily } from "@/lib/platform/os"
import {
  checkForUpdate,
  getUpdateCheckOptions,
  type AvailableUpdate,
  type UpdateCheckOptions,
} from "@/lib/tauri/updater"

import {
  bestCatalogEntry,
  isCatalogReleaseExcluded,
  resolveDesktopReleaseNotes,
  type LookupOptions,
} from "./catalog-lookup"
import { fetchVerifiedCatalog } from "./catalog-client"
import { desktopInstallsInPlace, desktopTarget } from "./adapters/desktop-adapter"
import { rolloutVerdict } from "./rollout"

export interface DesktopUpdateCheckDeps {
  fetchCatalog?: typeof fetchVerifiedCatalog
  checkNative?: typeof checkForUpdate
  osFamily?: () => OsFamily
  appVersion?: string
  catalogUrl?: string
  target?: string
}

export async function checkDesktopUpdateCandidate(
  options?: UpdateCheckOptions,
  deps: DesktopUpdateCheckDeps = {}
): Promise<AvailableUpdate | null> {
  const resolved = options ?? getUpdateCheckOptions()
  const os = deps.osFamily?.() ?? detectOsFamily()
  const appVersion = deps.appVersion ?? APP_VERSION
  // The Update Center runtime owns its settings read; the deferred boot
  // initializers already load it, so this adds no chunk to a check.
  const catalogUrl =
    deps.catalogUrl ?? (await import("./runtime")).readUpdateCenterSettings().catalogUrl

  const fetchCatalog = deps.fetchCatalog ?? fetchVerifiedCatalog
  const catalogOutcome = await fetchCatalog(
    { channel: resolved.channel, rolloutBucket: resolved.rolloutBucket },
    { catalogUrl, platform: os }
  ).catch(() => ({ status: "unavailable" as const, error: new Error("catalog_unavailable") }))

  const lookupOptions: LookupOptions = {
    kind: "desktop",
    assetId: "app",
    executor: "tauri",
    currentVersion: appVersion,
    channel: resolved.channel,
    target: deps.target ?? desktopTarget(os),
    appVersion,
  }

  if (catalogOutcome.status === "ok") {
    const entry = bestCatalogEntry(catalogOutcome.entries, lookupOptions)
    if (entry) {
      if (
        rolloutVerdict(entry.rollout, resolved.rolloutBucket, {
          manual: resolved.manual ?? false,
        }) !== "offered"
      ) {
        // Catalog explicitly paused or held back this release; never fall back to native (HU-10).
        return null
      }
      if (!desktopInstallsInPlace(os)) {
        return {
          version: entry.version,
          body: resolveDesktopReleaseNotes(entry.releaseNotes, undefined),
          date: entry.releasedAt,
          downloadUrl: entry.url,
          signature: entry.signature,
        }
      }
      const checkNative = deps.checkNative ?? checkForUpdate
      const nativeUpdate = await checkNative(resolved)
      if (nativeUpdate && nativeUpdate.version === entry.version) {
        return {
          ...nativeUpdate,
          // A04: signed catalog notes always win over native fallback notes so
          // About and Update Center stay identical; empty native strings never
          // mask valid catalog notes.
          body: resolveDesktopReleaseNotes(entry.releaseNotes, nativeUpdate.body),
          date: entry.releasedAt ?? nativeUpdate.date,
          downloadUrl: entry.url ?? nativeUpdate.downloadUrl,
          signature: entry.signature ?? nativeUpdate.signature,
        }
      }
      // Never let an unreviewed native fallback version supersede the signed
      // catalog's offered release (HU-10). Surface the divergence explicitly.
      return {
        version: entry.version,
        body: resolveDesktopReleaseNotes(entry.releaseNotes, undefined),
        date: entry.releasedAt,
        downloadUrl: entry.url,
        signature: entry.signature,
        ...(nativeUpdate && nativeUpdate.version !== entry.version
          ? { catalogMismatch: true }
          : {}),
      }
    }
  }

  const checkNative = deps.checkNative ?? checkForUpdate
  const nativeUpdate = await checkNative(resolved)
  if (!nativeUpdate) return null
  if (
    catalogOutcome.status === "ok" &&
    isCatalogReleaseExcluded(catalogOutcome.entries, lookupOptions, nativeUpdate.version)
  ) {
    return null
  }
  const normalizedNative: AvailableUpdate = {
    ...nativeUpdate,
    body: resolveDesktopReleaseNotes(undefined, nativeUpdate.body),
  }
  if (catalogOutcome.status === "unavailable") {
    return { ...normalizedNative, catalogDegraded: true }
  }
  return normalizedNative
}
