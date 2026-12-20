/**
 * A person's standing plugin-permission decisions (ADR-0013, ADR-0020 tiers).
 *
 * The permission guard rebuilds every plugin's grants and tiers from its
 * manifest each time the plugin registers (load, reload, update, restart).
 * Anything a person decided — revoking a permission, choosing a tier,
 * unticking a capability on the WASM review sheet — is kept in the account's
 * `pluginPermissions` table and laid over the manifest defaults by the guard.
 *
 * Callers apply the live change (grant, revoke, setTier) themselves, because
 * each has its own ordering with the native ledger; these helpers record the
 * decision in the guard's durable layer and persist it.
 *
 * Scope: the account database only. A revocation written straight into the
 * native ledger (CLI, paired-device RPC) is not a saved decision and the next
 * load mirrors the manifest grant again.
 */

import {
  deletePermissionDecisions,
  listPermissionDecisions,
  putPermissionDecision,
  replacePermissionDecisions,
} from "@/lib/db/plugin-permissions"
import type { PluginPermissionDecision, PluginPermissionRow } from "@/lib/db/plugin-types"
import type { PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import {
  getPermissionGuard,
  type DurablePermissionDecisions,
  type PluginPermissionTier,
} from "./permission-guard"

type ChosenDecision = Exclude<PluginPermissionDecision, "default">

const TIER_OF_DECISION: Record<ChosenDecision, PluginPermissionTier> = {
  allow: "silent",
  ask: "confirm",
  deny: "forbid",
}

const DECISION_OF_TIER: Record<PluginPermissionTier, ChosenDecision> = {
  silent: "allow",
  confirm: "ask",
  forbid: "deny",
}

function isChosenDecision(value: unknown): value is ChosenDecision {
  return value === "allow" || value === "ask" || value === "deny"
}

/** Fold stored rows into the guard's durable shape. Rows for other plugins are ignored. */
export function decisionsFromRows(
  pluginId: string,
  rows: readonly PluginPermissionRow[]
): DurablePermissionDecisions {
  const revoked = new Set<PluginPermission>()
  const tiers = new Map<PluginPermission, PluginPermissionTier>()
  for (const row of rows) {
    if (row.pluginId !== pluginId) continue
    const permission = row.permission as PluginPermission
    if (row.revoked === true) revoked.add(permission)
    if (isChosenDecision(row.decision)) tiers.set(permission, TIER_OF_DECISION[row.decision])
  }
  return { revoked, tiers }
}

/**
 * Read a plugin's saved decisions and install them in the guard. Call it
 * before the guard registers the plugin so registration applies them.
 * A read failure propagates: loading without the person's revocations would
 * hand back permissions they took away.
 */
export async function loadPermissionDecisions(
  pluginId: string
): Promise<DurablePermissionDecisions> {
  const decisions = decisionsFromRows(pluginId, await listPermissionDecisions(pluginId))
  getPermissionGuard().setDurableDecisions(pluginId, decisions)
  return decisions
}

async function persistDecision(pluginId: string, permission: PluginPermission): Promise<void> {
  const durable = getPermissionGuard().getDurableDecisions(pluginId)
  const tier = durable?.tiers.get(permission)
  await putPermissionDecision({
    pluginId,
    permission,
    decision: tier ? DECISION_OF_TIER[tier] : "default",
    revoked: durable?.revoked.has(permission) ?? false,
    grantedBy: "user",
  })
}

/**
 * Record that a person revoked (`true`) or granted back (`false`) a
 * permission. The caller has already applied the live grant/revoke.
 */
export async function recordRevocation(
  pluginId: string,
  permissions: readonly PluginPermission[],
  revoked: boolean
): Promise<void> {
  const guard = getPermissionGuard()
  for (const permission of permissions) {
    guard.updateDurableDecision(pluginId, permission, { revoked })
  }
  for (const permission of permissions) await persistDecision(pluginId, permission)
}

/**
 * Record the tier a person chose. Choosing the permission's default tier
 * clears the saved choice instead of pinning it — but only when it is the
 * default under both postures. Choosing "allow" for a permission the
 * `strict` posture would confirm is exactly the decision that exempts it, so
 * it is saved; so is choosing "ask" for a permission that runs silently under
 * `balanced`, so it keeps asking after the posture is relaxed. The caller has
 * already applied the live tier.
 */
export async function recordTierDecision(
  pluginId: string,
  permission: PluginPermission,
  tier: PluginPermissionTier
): Promise<void> {
  const guard = getPermissionGuard()
  const isDefault =
    tier === guard.getDefaultTier(permission) &&
    tier === guard.getEffectiveDefaultTier(pluginId, permission)
  guard.updateDurableDecision(pluginId, permission, { tier: isDefault ? null : tier })
  await persistDecision(pluginId, permission)
}

/**
 * Record the outcome of a capability review (the WASM grant sheet or the
 * cogpack review). A ticked capability is allowed outright — the guest cannot
 * be asked per call — so every ticked capability is recorded as `allow` and
 * its tier set live. That includes capabilities that run silently by default:
 * the tick is an explicit decision, and without it the `strict` posture would
 * move them to "confirm", which a WASM guest can never answer. An unticked
 * one is recorded as revoked. Live grants and revocations are the caller's.
 */
export async function recordCapabilityReview(
  pluginId: string,
  offered: readonly PluginPermission[],
  granted: ReadonlySet<PluginPermission>
): Promise<void> {
  const guard = getPermissionGuard()
  const reviewed = Array.from(new Set(offered))
  for (const permission of reviewed) {
    if (granted.has(permission)) {
      guard.updateDurableDecision(pluginId, permission, { revoked: false, tier: "silent" })
      guard.setTier(pluginId, permission, "silent")
    } else {
      guard.updateDurableDecision(pluginId, permission, { revoked: true })
    }
  }
  for (const permission of reviewed) await persistDecision(pluginId, permission)
}

/** The saved rows for a plugin, to restore if a replacement fails. */
export function snapshotPermissionDecisions(pluginId: string): Promise<PluginPermissionRow[]> {
  return listPermissionDecisions(pluginId)
}

/** Put back a snapshot taken by `snapshotPermissionDecisions` (store and guard). */
export async function restorePermissionDecisions(
  pluginId: string,
  rows: readonly PluginPermissionRow[]
): Promise<void> {
  await replacePermissionDecisions(pluginId, rows)
  const guard = getPermissionGuard()
  guard.forgetDurableDecisions(pluginId)
  guard.setDurableDecisions(pluginId, decisionsFromRows(pluginId, rows))
}

/** Forget every decision for an uninstalled plugin; a later install starts fresh. */
export async function forgetPermissionDecisions(pluginId: string): Promise<void> {
  await deletePermissionDecisions(pluginId)
  getPermissionGuard().forgetDurableDecisions(pluginId)
}
