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
 * - **Network.** Under strict a `*` allowlist entry admits nothing
 *   (`applySecurityPostureToNetworkAccess`). The list names the plugins that
 *   hold a usable network permission and whose effective allowlist — the
 *   declaration with the person's edits (`userOverrides.network`) — reaches
 *   any host (`hasWildcardEgress`), with the named domains they keep. A plugin
 *   that declares no domains is not listed: it is refused under both
 *   postures, so Strict changes nothing for it.
 */

import type { PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import type { PluginPermissionRow, PluginUserOverrides } from "@/lib/db/plugin-types"
import { listPlugins } from "@/lib/db/plugins"
import { listAllPermissionDecisions } from "@/lib/db/plugin-permissions"
import {
  applyNetworkAllowlistOverrides,
  applySecurityPostureToNetworkAccess,
  effectiveNetworkDomains,
  hasWildcardEgress,
  type NetworkAllowlist,
} from "./network-allowlist"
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
  /** The manifest's `networkAccess`. */
  networkAccess?: NetworkAllowlist
  /** The person's allowlist edits (`PluginRow.userOverrides.network`). */
  networkOverrides?: PluginUserOverrides["network"]
}

export interface StrictPostureImpactInput {
  plugins: readonly StrictPostureImpactPlugin[]
  /** Every saved decision row (any plugin). */
  decisions: readonly PluginPermissionRow[]
  /** The tier a permission registers at when nobody chose one (`PermissionGuard.getDefaultTier`). */
  defaultTier: (permission: PluginPermission) => PluginPermissionTier
}

export interface StrictPostureImpact {
  /** Plugins whose wildcard egress Strict stops. */
  network: Array<{
    pluginId: string
    reason: "wildcard-egress"
    /** Named domains the plugin can still reach under strict; empty means no network at all. */
    keptDomains: string[]
  }>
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
      const effective = applyNetworkAllowlistOverrides(
        plugin.networkAccess,
        plugin.networkOverrides
      )
      if (hasWildcardEgress(effective)) {
        network.push({
          pluginId: plugin.pluginId,
          reason: "wildcard-egress",
          keptDomains: effectiveNetworkDomains(
            applySecurityPostureToNetworkAccess(effective, "strict")
          ),
        })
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
      networkOverrides: row.userOverrides?.network,
    })),
    decisions,
    defaultTier: (permission) => guard.getDefaultTier(permission),
  })
}
