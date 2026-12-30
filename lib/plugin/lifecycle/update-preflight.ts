/**
 * What an update must settle before it replaces an installed package: whether
 * the new manifest asks for more than the user granted, and whether its data
 * can follow it. Pure, so the desktop updater and a paired client updating a
 * plugin on its Host refuse the same updates.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import {
  describeWidenedManifestScopes,
  listWidenedManifestScopes,
  widenedManifestScopeKey,
  type WidenedManifestScopeDetails,
} from "../security/manifest-scope"

export interface UpdateScopeReview {
  pluginId: string
  targetVersion: string
  widenedScopes: string[]
  details: WidenedManifestScopeDetails
  approvalKey: string
}

export interface ApprovedUpdateScopeReview {
  approvalKey: string
  /** Explicit WASM preopen paths approved for this update; defaults to the widened preopens. */
  approvedWasmPreopens?: string[]
}

export class PluginUpdateScopeReviewError extends Error {
  readonly review: UpdateScopeReview
  constructor(review: UpdateScopeReview) {
    super(`PLUGIN_UPDATE_PERMISSION_REVIEW_REQUIRED: ${review.widenedScopes.join(", ")}`)
    this.name = "PluginUpdateScopeReviewError"
    this.review = review
  }
}

function preservesTable(current: string, next: string | undefined): boolean {
  if (next === undefined) return false
  if (current === next) return true
  const [primary, ...indexes] = current.split(",").map((spec) => spec.trim())
  const [nextPrimary, ...nextIndexes] = next.split(",").map((spec) => spec.trim())
  if (primary !== nextPrimary) return false
  const names = new Set<string>()
  for (const index of nextIndexes) {
    const name = index.replace(/[&*\s]/g, "")
    if (!name || names.has(name)) return false
    names.add(name)
    if (!indexes.includes(index) && (index.includes("&") || index.includes("++"))) return false
  }
  return indexes.every((index) => nextIndexes.includes(index))
}

/**
 * Throws {@link PluginUpdateScopeReviewError} until the user approved exactly
 * what `next` widens; returns that review, or null when it widens nothing.
 */
export function reviewUpdateManifest(
  current: PluginManifest | undefined,
  next: PluginManifest,
  approvedScopeReview?: ApprovedUpdateScopeReview
): UpdateScopeReview | null {
  if (!current) throw new Error(`Installed plugin manifest is unavailable for ${next.id}`)
  // A permission the user already granted is only as wide as the scope the
  // manifest attaches to it, so a wider command, file, WASM preopen or
  // network scope needs the same review as a new permission. Restoring the
  // runtime afterwards syncs whatever this manifest declares, so nothing wider
  // may get past here unless explicitly approved for this exact diff.
  const widened = listWidenedManifestScopes(current, next)
  let matchedReview: UpdateScopeReview | null = null
  if (widened.length > 0) {
    const details = describeWidenedManifestScopes(current, next)
    const review: UpdateScopeReview = {
      pluginId: next.id,
      targetVersion: next.version,
      widenedScopes: widened,
      details,
      approvalKey: widenedManifestScopeKey(next.version, details),
    }
    if (!approvedScopeReview || approvedScopeReview.approvalKey !== review.approvalKey) {
      throw new PluginUpdateScopeReviewError(review)
    }
    matchedReview = review
  }

  const currentTables = new Map(
    (current.dexie?.tables || []).map((table) => [table.name, table.schema])
  )
  const nextTables = new Map((next.dexie?.tables || []).map((table) => [table.name, table.schema]))
  const destructiveSchemaChange = [...currentTables].some(
    ([name, schema]) => !preservesTable(schema, nextTables.get(name))
  )
  if (!destructiveSchemaChange) return matchedReview

  const currentMajor = Number.parseInt(current.version.split(".")[0] || "", 10)
  const nextMajor = Number.parseInt(next.version.split(".")[0] || "", 10)
  if (
    !Number.isInteger(currentMajor) ||
    !Number.isInteger(nextMajor) ||
    nextMajor <= currentMajor
  ) {
    throw new Error(
      "PLUGIN_UPDATE_MIGRATION_REQUIRED: destructive Dexie schema changes require a new major version"
    )
  }
  if (!next.dexie?.migrations?.some((migration) => migration.toVersion === nextMajor)) {
    throw new Error(
      `PLUGIN_UPDATE_MIGRATION_REQUIRED: no migration targets schema version ${nextMajor}`
    )
  }
  return matchedReview
}
