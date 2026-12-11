/**
 * Turning verified catalog entries into candidates.
 *
 * Shared by every adapter so channel, revocation, compatibility and version
 * comparison are decided once. An adapter that hand-rolled this would be the
 * place a revoked release quietly came back.
 */

import type {
  UpdateAssetKind,
  UpdateCandidate,
  UpdateChannel,
  UpdateExecutor,
} from "@cognia/agent-config-types"

import type { CatalogEntry } from "./catalog-types"

/** Channels a device on `channel` is allowed to see, most stable first. */
export function visibleChannels(channel: UpdateChannel): UpdateChannel[] {
  if (channel === "canary") return ["stable", "beta", "canary"]
  if (channel === "beta") return ["stable", "beta"]
  return ["stable"]
}

/**
 * SemVer 2.0.0 §11 precedence compare tolerating a `v` prefix and short cores.
 *
 * Prerelease identifiers are compared dot-by-dot: numeric identifiers compare
 * as integers (`beta.2 < beta.10`), numeric identifiers always have lower
 * precedence than non-numeric identifiers, shorter prefixes rank lower when
 * all preceding identifiers match, and build metadata (`+...`) is ignored.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const withoutBuild = v.trim().replace(/^v/i, "").split("+", 1)[0] ?? ""
    const dashIndex = withoutBuild.indexOf("-")
    const core = dashIndex === -1 ? withoutBuild : withoutBuild.slice(0, dashIndex)
    const preRaw = dashIndex === -1 ? "" : withoutBuild.slice(dashIndex + 1)
    const parts = core.split(".").map((n) => Number.parseInt(n, 10) || 0)
    while (parts.length < 3) parts.push(0)
    const pre = preRaw ? preRaw.split(".") : []
    return { parts, pre }
  }
  const left = parse(a)
  const right = parse(b)
  for (let i = 0; i < 3; i += 1) {
    if (left.parts[i] !== right.parts[i]) return left.parts[i] < right.parts[i] ? -1 : 1
  }
  // A release outranks any prerelease of the same core version.
  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  const len = Math.max(left.pre.length, right.pre.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= left.pre.length) return -1
    if (i >= right.pre.length) return 1
    const l = left.pre[i]!
    const r = right.pre[i]!
    if (l === r) continue
    const lNumeric = /^\d+$/.test(l)
    const rNumeric = /^\d+$/.test(r)
    if (lNumeric && rNumeric) {
      const ln = Number(l)
      const rn = Number(r)
      if (ln !== rn) return ln < rn ? -1 : 1
      continue
    }
    if (lNumeric) return -1
    if (rNumeric) return 1
    return l < r ? -1 : 1
  }
  return 0
}

/** Normalize optional release notes so empty/whitespace strings never mask valid notes (A04). */
export function normalizeReleaseNotes(notes: string | null | undefined): string | undefined {
  if (typeof notes !== "string") return undefined
  const trimmed = notes.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Shared desktop release notes precedence for About and Update Center (A04).
 *
 * Always prefers non-empty signed catalog release notes over the uncurated
 * native fallback feed, falling back to non-empty native notes only when the
 * catalog provides none. Empty strings never mask valid notes.
 */
export function resolveDesktopReleaseNotes(
  catalogNotes: string | null | undefined,
  nativeNotes: string | null | undefined
): string | undefined {
  return normalizeReleaseNotes(catalogNotes) ?? normalizeReleaseNotes(nativeNotes)
}

/**
 * Derive the deterministic Android `versionCode` for a supported SemVer string
 * (mirrors `scripts/sync/version-sync.mjs:getAndroidVersion`), or null when
 * outside the mobile version-code scheme.
 */
export function androidVersionCodeFor(version: string): number | null {
  const match =
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.(0|[1-9]\d*))?$/i.exec(
      version.trim()
    )
  if (!match) return null
  const [major, minor, patch] = match.slice(1, 4).map(Number)
  if (major > 99 || minor > 99 || patch > 99) return null
  const stageName = match[4]?.toLowerCase()
  const stageNum = match[5] !== undefined ? Number(match[5]) : 0
  if (stageName && stageNum > 499) return null
  const stage =
    stageName === "alpha"
      ? 1 + stageNum
      : stageName === "beta"
        ? 501 + stageNum
        : stageName === "rc"
          ? 1001 + stageNum
          : 1999
  return (major * 10000 + minor * 100 + patch) * 2000 + stage
}

export function isNewerVersion(candidate: string, current: string | null): boolean {
  if (!current) return true
  return compareVersions(candidate, current) > 0
}

export interface LookupOptions {
  kind: UpdateAssetKind
  assetId: string
  executor: UpdateExecutor
  currentVersion: string | null
  channel: UpdateChannel
  /** Platform triple filter, matched against `entry.target` when both exist. */
  target?: string
  /** Host app version, checked against `compatibility.minAppVersion`. */
  appVersion?: string
}

function matchesAsset(entry: CatalogEntry, options: LookupOptions): boolean {
  return (
    entry.kind === options.kind &&
    entry.assetId === options.assetId &&
    (!options.target || !entry.target || entry.target === options.target)
  )
}

function isEligibleRelease(entry: CatalogEntry, options: LookupOptions): boolean {
  if (entry.revoked || !visibleChannels(options.channel).includes(entry.channel)) return false
  if (!isNewerVersion(entry.version, options.currentVersion)) return false
  const min = entry.compatibility?.minAppVersion
  if (min && options.appVersion && compareVersions(options.appVersion, min) < 0) return false
  const max = entry.compatibility?.maxAppVersion
  if (max && options.appVersion && compareVersions(options.appVersion, max) > 0) return false
  return true
}

/** Refuse known catalog exclusions without treating catalog lag as a veto. */
export function isCatalogReleaseExcluded(
  entries: readonly CatalogEntry[] | null,
  options: LookupOptions,
  version: string
): boolean {
  if (isRevokedRelease(entries, options.kind, options.assetId, version)) return true
  return (
    entries?.some(
      (entry) =>
        matchesAsset(entry, options) &&
        entry.version === version &&
        !isEligibleRelease(entry, options)
    ) ?? false
  )
}

function buildRevocationIndex(
  entries: readonly CatalogEntry[],
  kind: UpdateAssetKind,
  assetId: string
): { allRevoked: boolean; versions: Set<string> } {
  let allRevoked = false
  const versions = new Set<string>()
  for (const entry of entries) {
    if (entry.revoked !== true || entry.kind !== kind || entry.assetId !== assetId) continue
    if (entry.version === "*") allRevoked = true
    else versions.add(entry.version)
  }
  return { allRevoked, versions }
}

/**
 * Best eligible, non-revoked catalog entry for one asset, retaining artifact metadata.
 * Uses a single O(N) revocation pass instead of rescanning the catalog per entry (P05).
 */
export function bestCatalogEntry(
  entries: readonly CatalogEntry[] | null,
  options: LookupOptions
): CatalogEntry | null {
  if (!entries || entries.length === 0) return null
  const revocations = buildRevocationIndex(entries, options.kind, options.assetId)
  if (revocations.allRevoked) return null

  let best: CatalogEntry | null = null
  for (const entry of entries) {
    if (!matchesAsset(entry, options)) continue
    if (revocations.versions.has(entry.version)) continue
    if (!isEligibleRelease(entry, options)) continue
    if (!best || compareVersions(entry.version, best.version) > 0) {
      best = entry
    }
  }
  return best
}

/**
 * Find the exact catalog entry matching a store-reported version name or
 * Android build code (A05). Never falls back to a different version so notes
 * and criticality stay strictly bound to what the store will actually install.
 */
export function findCatalogEntryForVersion(
  entries: readonly CatalogEntry[] | null,
  options: LookupOptions,
  target: { versionName?: string | null; versionCode?: string | null }
): CatalogEntry | null {
  if (!entries || entries.length === 0) return null
  const revocations = buildRevocationIndex(entries, options.kind, options.assetId)
  if (revocations.allRevoked) return null

  const wantedName = target.versionName?.trim().replace(/^v/i, "") || null
  const wantedCode =
    target.versionCode !== undefined && target.versionCode !== null
      ? Number.parseInt(String(target.versionCode).trim(), 10)
      : Number.NaN
  const hasValidCode = Number.isInteger(wantedCode) && wantedCode > 0

  if (!wantedName && !hasValidCode) return null

  const channels = visibleChannels(options.channel)
  for (const entry of entries) {
    if (!matchesAsset(entry, options)) continue
    if (entry.revoked || revocations.versions.has(entry.version)) continue
    if (!channels.includes(entry.channel)) continue

    const entryVersion = entry.version.trim().replace(/^v/i, "")
    if (wantedName) {
      if (entryVersion === wantedName) return entry
    } else if (hasValidCode) {
      if (androidVersionCodeFor(entryVersion) === wantedCode) return entry
    }
  }
  return null
}

/** Build an UpdateCandidate directly from an already-selected CatalogEntry (P05). */
export function candidateFromEntry(best: CatalogEntry, options: LookupOptions): UpdateCandidate {
  return {
    assetId: options.assetId,
    kind: options.kind,
    executor: options.executor,
    currentVersion: options.currentVersion,
    targetVersion: best.version,
    channel: best.channel,
    criticality: best.criticality,
    compatibility: best.compatibility,
    releaseNotes: normalizeReleaseNotes(best.releaseNotes),
    releasedAt: best.releasedAt,
    rollout: best.rollout,
    source: "catalog",
    provenance: "verified",
    sizeBytes: best.sizeBytes,
    permissionsExpanded: best.permissionsExpanded,
    externalUrl: best.externalUrl,
  }
}

export function bestCandidate(
  entries: readonly CatalogEntry[] | null,
  options: LookupOptions
): UpdateCandidate | null {
  const best = bestCatalogEntry(entries, options)
  if (!best) return null
  return candidateFromEntry(best, options)
}

/**
 * Whether the catalog has explicitly pulled a specific asset version.
 *
 * Applied by the plugin and skill adapters before they offer a marketplace
 * update, so a revoked publisher or a blocklisted build cannot come back in
 * through a registry that has not caught up yet.
 */
export function isRevokedRelease(
  entries: readonly CatalogEntry[] | null,
  kind: UpdateAssetKind,
  assetId: string,
  version: string
): boolean {
  if (!entries) return false
  return entries.some(
    (entry) =>
      entry.revoked === true &&
      entry.kind === kind &&
      entry.assetId === assetId &&
      (entry.version === version || entry.version === "*")
  )
}

/** Publisher and signature facts the catalog knows about one asset version. */
export function releaseProvenance(
  entries: readonly CatalogEntry[] | null,
  kind: UpdateAssetKind,
  assetId: string,
  version: string
): "verified" | "unsigned" | "revoked" {
  if (isRevokedRelease(entries, kind, assetId, version)) return "revoked"
  if (!entries) return "unsigned"
  const match = entries.find(
    (entry) => entry.kind === kind && entry.assetId === assetId && entry.version === version
  )
  return match ? "verified" : "unsigned"
}
