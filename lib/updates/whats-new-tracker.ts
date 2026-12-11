"use client"

/**
 * Post-upgrade version awareness tracker (A08).
 *
 * Persists the last acknowledged installed app version device-locally so that
 * when an upgrade completes and the update candidate disappears, the user can
 * see a dismissible "What's new" summary of changes since their previous
 * version (including migration and rollback guidance).
 */

import { RELEASES, releasesBetween, type ReleaseNote } from "@/lib/constants/release-notes"
import { compareVersions } from "@/lib/updates/catalog-lookup"

export const LAST_SEEN_VERSION_STORAGE_KEY = "cognia.updates.lastSeenVersion.v1"

export interface VersionStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface PostUpgradeSummary {
  previousVersion: string
  currentVersion: string
  releases: ReleaseNote[]
}

function defaultStorage(): VersionStorage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

/**
 * Check whether the running version is newer than the last acknowledged version.
 * On first run (no stored version), seeds the current version quietly and
 * returns null so brand-new installs are not greeted with an upgrade banner.
 */
export function readPostUpgradeWhatsNew(
  currentVersion: string,
  options: {
    storage?: VersionStorage | null
    releases?: readonly ReleaseNote[]
  } = {}
): PostUpgradeSummary | null {
  const current = currentVersion.trim().replace(/^v/i, "")
  if (!current) return null
  const storage = options.storage === undefined ? defaultStorage() : options.storage
  if (!storage) return null

  let previous: string | null = null
  try {
    previous = storage.getItem(LAST_SEEN_VERSION_STORAGE_KEY)?.trim() || null
  } catch {
    return null
  }

  if (!previous) {
    try {
      storage.setItem(LAST_SEEN_VERSION_STORAGE_KEY, current)
    } catch {
      // Ignore storage quota/privacy restrictions.
    }
    return null
  }

  if (compareVersions(current, previous) <= 0) return null

  return {
    previousVersion: previous,
    currentVersion: current,
    releases: releasesBetween(previous, current, options.releases ?? RELEASES),
  }
}

/** Dismiss the post-upgrade summary for `currentVersion`. */
export function acknowledgeCurrentVersion(
  currentVersion: string,
  storage: VersionStorage | null = defaultStorage()
): void {
  const current = currentVersion.trim().replace(/^v/i, "")
  if (!current || !storage) return
  try {
    storage.setItem(LAST_SEEN_VERSION_STORAGE_KEY, current)
  } catch {
    // Best-effort persistence.
  }
}
