/**
 * What switching to the `strict` security posture would change, for the
 * Governance view to show before the person turns it on.
 *
 * Two effects, each computed from what the plugins declare and what the
 * person saved, never from a live guard (a plugin that is installed but not
 * loaded is affected just the same):
 *
 * - **Permissions.** Under strict, every declared permission that would run
 *   silently confirms each call instead, unless the person saved an `allow`
 *   decision for it (`PermissionGuard.getTier`). Revoked permissions are not
 *   listed; they are not usable under either posture.
 * - **Network.** A plugin holding a network permission without declaring the
 *   domains it may reach is refused every request (`evaluateEgress`). The
 *   list names those plugins so the person can see which ones go offline.
 */

import type { PluginPermission } from "@/types/plugin"
import type { PluginPermissionRow } from "@/lib/db/plugin-types"
import { listPlugins } from "@/lib/db/plugins"
import { listAllPermissionDecisions } from "@/lib/db/plugin-permissions"
import type { NetworkAllowlist } from "./network-allowlist"
import {
  expandLegacyPermissions,
  getPermissionGuard,
  type PluginPermissionTier,
} from "./permission-guard"
import { decisionsFromRows } from "./permission-decisions"

export interface StrictPostureImpactPlugin {
  pluginId: string
  /** Manifest-declared permissions. */
  permissions: readonly PluginPermission[]
  networkAccess?: NetworkAllowlist
}

export interface StrictPostureImpactInput {
  plugins: readonly StrictPostureImpactPlugin[]
  /** Every saved decision row (any plugin). */
  decisions: readonly PluginPermissionRow[]
  /** The tier a permission registers at when nobody chose one (`PermissionGuard.getDefaultTier`). */
  defaultTier: (permission: PluginPermission) => PluginPermissionTier
}

export interface StrictPostureImpact {
  network: Array<{ pluginId: string; reason: "no-allowed-domains" }>
  permissions: Array<{
    pluginId: string
    permission: PluginPermission
    from: "silent"
    to: "confirm"
  }>
}

const NETWORK_PERMISSIONS: ReadonlySet<PluginPermission> = new Set<PluginPermission>([
  "network:fetch",
  "network:upload",
  "network:websocket",
])

/** Whether a manifest names at least one domain its requests may reach. */
function declaresDomains(access: NetworkAllowlist | undefined): boolean {
  const domains = access?.allowedDomains ?? access?.rules?.map((rule) => rule.domain)
  return (domains ?? []).some((domain) => typeof domain === "string" && domain.trim().length > 0)
}

/** The impact of the strict posture. Pure; sorted by plugin, then permission. */
export function computeStrictPostureImpact(input: StrictPostureImpactInput): StrictPostureImpact {
  const rowsByPlugin = new Map<string, PluginPermissionRow[]>()
  for (const row of input.decisions) {
    const rows = rowsByPlugin.get(row.pluginId) ?? []
    rows.push(row)
    rowsByPlugin.set(row.pluginId, rows)
  }

  const network: StrictPostureImpact["network"] = []
  const permissions: StrictPostureImpact["permissions"] = []
  const plugins = [...input.plugins].sort((a, b) => a.pluginId.localeCompare(b.pluginId))
  for (const plugin of plugins) {
    const declared = expandLegacyPermissions(plugin.permissions)
    const saved = decisionsFromRows(plugin.pluginId, rowsByPlugin.get(plugin.pluginId) ?? [])

    const usable = [...declared].filter((permission) => !saved.revoked.has(permission))
    if (usable.some((permission) => NETWORK_PERMISSIONS.has(permission))) {
      if (!declaresDomains(plugin.networkAccess)) {
        network.push({ pluginId: plugin.pluginId, reason: "no-allowed-domains" })
      }
    }

    for (const permission of usable.sort()) {
      const savedTier = saved.tiers.get(permission)
      const balancedTier = savedTier ?? input.defaultTier(permission)
      if (balancedTier !== "silent") continue
      // A saved "allow" is the person's exemption from the posture.
      if (savedTier === "silent") continue
      permissions.push({ pluginId: plugin.pluginId, permission, from: "silent", to: "confirm" })
    }
  }
  return { network, permissions }
}

function manifestPermissions(manifest: Record<string, unknown> | undefined): PluginPermission[] {
  const declared = manifest?.permissions
  return Array.isArray(declared)
    ? declared.filter((value): value is PluginPermission => typeof value === "string")
    : []
}

function manifestNetworkAccess(
  manifest: Record<string, unknown> | undefined
): NetworkAllowlist | undefined {
  const access = manifest?.networkAccess
  return access && typeof access === "object" ? (access as NetworkAllowlist) : undefined
}

/**
 * The strict posture's impact on every installed plugin, from the account's
 * plugin rows and saved decisions. Reads Dexie only (imported statically, so
 * a live query keeps observing across its awaits) and re-runs when either
 * table changes.
 */
export async function loadStrictPostureImpact(): Promise<StrictPostureImpact> {
  const [rows, decisions] = await Promise.all([listPlugins(), listAllPermissionDecisions()])
  const guard = getPermissionGuard()
  return computeStrictPostureImpact({
    plugins: rows.map((row) => ({
      pluginId: row.id,
      permissions: manifestPermissions(row.manifest),
      networkAccess: manifestNetworkAccess(row.manifest),
    })),
    decisions,
    defaultTier: (permission) => guard.getDefaultTier(permission),
  })
}
