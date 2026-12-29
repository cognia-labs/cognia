/**
 * Persist the user's WASM capability grant decision into the permission
 * guard. The grant sheet (`WasmCapabilityGrantSheet`) emits a
 * `WasmCapabilityGrantDecision`; this module is the headless writer that
 * applies it without needing React context.
 *
 * Lives outside React on purpose so the class-based `PluginManager` can
 * call it during programmatic install (e.g. from a CLI dev-reload), not
 * only from the install UI.
 */

import { loggers } from "../core/logger"
import {
  clearWasmGrantRecords,
  listWasmGrantRecords,
  replaceWasmGrantRecords,
} from "@/lib/db/wasm-grant-ledger"
import { getPermissionGuard, WASM_UNIMPLEMENTED_PERMISSIONS } from "./permission-guard"
import { recordCapabilityReview } from "./permission-decisions"
import type { PluginManifest, PluginPermission } from "@cognia/plugin-contract/types/plugin/index"

const wasmGrantLogger = loggers.manager.child
  ? loggers.manager.child("wasm-grant")
  : loggers.manager

export interface WasmCapabilityGrantDecision {
  pluginId: string
  grantedPermissions: PluginPermission[]
  grantedPreopens: string[]
}

/** What a person decided about a staged package before it is committed. */
export interface StagedPackageReview {
  grant: WasmCapabilityGrantDecision
  /** Settings to save together with the package. */
  config?: Record<string, unknown>
}

/**
 * What the grant sheet pre-selects for `manifest`: every declared permission
 * the WASM host actually implements, and every declared preopen. Also what a
 * cogpack import grants after the user approved the combined review
 * (ADR-0209), so both consents mean the same thing.
 */
export function defaultWasmGrantDecision(manifest: {
  id: string
  permissions?: PluginPermission[]
  wasm?: { fs?: { preopens?: string[] } }
}): WasmCapabilityGrantDecision {
  const unimplemented = new Set<PluginPermission>(WASM_UNIMPLEMENTED_PERMISSIONS)
  return {
    pluginId: manifest.id,
    grantedPermissions: (manifest.permissions ?? []).filter((p) => !unimplemented.has(p)).sort(),
    grantedPreopens: [...(manifest.wasm?.fs?.preopens ?? [])].sort(),
  }
}

export interface ApplyWasmGrantOptions {
  /**
   * Override the `grantedBy` field stamped on each permission grant.
   * Defaults to `"user"` — this helper is meant for the install-sheet
   * code path. `"system"` is appropriate when the host auto-restores
   * grants from a backup snapshot.
   */
  grantedBy?: "manifest" | "user" | "system"
  /**
   * Every capability the review offered (the manifest's declared
   * permissions). Ticked ones are saved as allowed, unticked ones as revoked,
   * so the choice outlives the next load (which rebuilds grants from the
   * manifest). Omit it when re-applying a snapshot whose saved decisions the
   * caller restores itself.
   */
  offeredPermissions?: readonly PluginPermission[]
}

const PREOPEN_STORAGE_KEY = "cognia:wasm-plugin:preopens"
export const WASM_GRANT_DRIFT_WARNING =
  "WASM preopen grants differ from the active plugin manifest; denied drifted paths until the user reviews permissions."

interface PreopenLedger {
  [pluginId: string]: string[]
}

export interface WasmGrantReconciliation {
  allowedPreopens: string[]
  deniedLedgerPreopens: string[]
  ungrantedManifestPreopens: string[]
  warning?: string
}

function readPreopenLedger(): PreopenLedger {
  if (typeof localStorage === "undefined") return {}
  try {
    const raw = localStorage.getItem(PREOPEN_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as PreopenLedger
    if (parsed && typeof parsed === "object") return parsed
    return {}
  } catch (error) {
    wasmGrantLogger.warn("Failed to read WASM preopen ledger", {
      error: error instanceof Error ? error.message : String(error),
    })
    return {}
  }
}

function writePreopenLedger(ledger: PreopenLedger): void {
  if (typeof localStorage === "undefined") return
  try {
    localStorage.setItem(PREOPEN_STORAGE_KEY, JSON.stringify(ledger))
  } catch (error) {
    wasmGrantLogger.warn("Failed to write WASM preopen ledger", {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Apply a grant decision: write each permission into the permission guard,
 * save the person's decision for every offered capability, and persist the
 * extra filesystem preopens for the install flow. Returns
 * the snapshot the caller should hand to the Rust host's
 * `plugin_wasm_load` command so the WASI ctx is built with the right
 * preopens.
 */
export async function applyWasmCapabilityGrant(
  decision: WasmCapabilityGrantDecision,
  options: ApplyWasmGrantOptions = {}
): Promise<{ permissions: PluginPermission[]; preopens: string[] }> {
  const guard = getPermissionGuard()
  const grantedBy = options.grantedBy ?? "user"
  // Snapshot existing grants so we can revoke anything the user removed
  // when re-running the sheet for an already-installed plugin.
  const existing = new Set(guard.getPluginPermissions(decision.pluginId))
  const granted = new Set(decision.grantedPermissions)

  for (const permission of granted) {
    guard.grant(decision.pluginId, permission, { grantedBy })
  }
  for (const stale of existing) {
    if (!granted.has(stale)) {
      guard.revoke(decision.pluginId, stale)
    }
  }
  if (options.offeredPermissions) {
    const unimplemented = new Set<PluginPermission>(WASM_UNIMPLEMENTED_PERMISSIONS)
    await recordCapabilityReview(
      decision.pluginId,
      options.offeredPermissions.filter((permission) => !unimplemented.has(permission)),
      granted
    )
  }

  const sortedPreopens = Array.from(new Set(decision.grantedPreopens)).sort()
  await replaceWasmGrantRecords(decision.pluginId, sortedPreopens, grantedBy)

  const ledger = readPreopenLedger()
  if (decision.grantedPreopens.length > 0) {
    ledger[decision.pluginId] = sortedPreopens
  } else {
    delete ledger[decision.pluginId]
  }
  writePreopenLedger(ledger)

  return {
    permissions: [...granted].sort() as PluginPermission[],
    preopens: ledger[decision.pluginId] ?? [],
  }
}

/**
 * Returns the persisted set of granted preopens for a plugin, used when
 * re-launching an already-installed WASM plugin so the host's WASI ctx
 * preopens are reapplied.
 */
/**
 * Append user-approved WASM preopen paths to a plugin's grant ledger without
 * disturbing its existing permissions or previously approved preopens.
 */
/**
 * Replace a plugin's persisted WASM preopen ledger with an exact set without
 * touching its runtime capability grants in `PermissionGuard` (used by update
 * rollback so failed updates restore prior preopens without revoking existing
 * runtime permissions, A11).
 */
export async function replaceApprovedWasmPreopens(
  pluginId: string,
  preopens: readonly string[],
  grantedBy: "user" | "system" = "user"
): Promise<string[]> {
  const normalized = Array.from(new Set(preopens.map((p) => p.trim()).filter(Boolean))).sort()
  if (normalized.length > 0) {
    await replaceWasmGrantRecords(pluginId, normalized, grantedBy)
  } else {
    await clearWasmGrantRecords(pluginId)
  }
  const ledger = readPreopenLedger()
  if (normalized.length > 0) {
    ledger[pluginId] = normalized
  } else {
    delete ledger[pluginId]
  }
  writePreopenLedger(ledger)
  return normalized
}

export async function addApprovedWasmPreopens(
  pluginId: string,
  preopens: readonly string[],
  grantedBy: "user" | "system" = "user"
): Promise<string[]> {
  const existing = await getGrantedPreopens(pluginId)
  return replaceApprovedWasmPreopens(pluginId, [...existing, ...preopens], grantedBy)
}

export async function getGrantedPreopens(pluginId: string): Promise<string[]> {
  const records = await listWasmGrantRecords(pluginId)
  if (records.length > 0) {
    return records.map((record) => record.preopen).sort()
  }

  const ledger = readPreopenLedger()
  const mirrored = Array.from(new Set(ledger[pluginId] ?? [])).sort()
  if (mirrored.length > 0) {
    await replaceWasmGrantRecords(pluginId, mirrored, "localStorage")
  }
  return mirrored
}

/**
 * Wipe every grant and preopen for a plugin. Called by the manager during
 * uninstall + by the per-plugin "revoke all" UI.
 */
export async function clearWasmCapabilityGrant(pluginId: string): Promise<void> {
  const guard = getPermissionGuard()
  guard.revokeAll(pluginId)
  await clearWasmGrantRecords(pluginId)
  const ledger = readPreopenLedger()
  if (pluginId in ledger) {
    delete ledger[pluginId]
    writePreopenLedger(ledger)
  }
}

export async function reconcileWasmGrantLedgerWithManifest(
  pluginId: string,
  manifestPreopens: readonly string[]
): Promise<WasmGrantReconciliation> {
  const granted = await getGrantedPreopens(pluginId)
  const manifest = Array.from(
    new Set(manifestPreopens.map((path) => path.trim()).filter(Boolean))
  ).sort()
  const grantedSet = new Set(granted)
  const manifestSet = new Set(manifest)
  const allowedPreopens = granted.filter((path) => manifestSet.has(path))
  const deniedLedgerPreopens = granted.filter((path) => !manifestSet.has(path))
  const ungrantedManifestPreopens = manifest.filter((path) => !grantedSet.has(path))
  const drifted = deniedLedgerPreopens.length > 0 || ungrantedManifestPreopens.length > 0
  if (drifted) {
    wasmGrantLogger.warn(WASM_GRANT_DRIFT_WARNING, {
      pluginId,
      deniedLedgerCount: deniedLedgerPreopens.length,
      ungrantedManifestCount: ungrantedManifestPreopens.length,
    })
  }
  return {
    allowedPreopens,
    deniedLedgerPreopens,
    ungrantedManifestPreopens,
    warning: drifted ? WASM_GRANT_DRIFT_WARNING : undefined,
  }
}

/**
 * The manifest exactly as the native WASM host may load it: the declared
 * preopens narrowed to the ones the user approved for this plugin (and still
 * declared by this version). The host builds every WASI store from the
 * manifest it was loaded with, so every load path — install preload, normal
 * activation, restart, update restore — goes through this one projection;
 * otherwise a path the user deselected, or one a new version added, would be
 * mounted unasked.
 */
export async function manifestWithGrantedPreopens(
  manifest: PluginManifest
): Promise<{ manifest: PluginManifest; reconciliation: WasmGrantReconciliation }> {
  const reconciliation = await reconcileWasmGrantLedgerWithManifest(
    manifest.id,
    manifest.wasm?.fs?.preopens ?? []
  )
  if (!manifest.wasm) return { manifest, reconciliation }
  return {
    manifest: {
      ...manifest,
      wasm: {
        ...manifest.wasm,
        fs: { ...(manifest.wasm.fs ?? {}), preopens: reconciliation.allowedPreopens },
      },
    },
    reconciliation,
  }
}
