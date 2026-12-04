"use client"

// Wraps lib/plugin/security/permission-guard.ts so UI components don't reach
// past the singleton accessor. All grant/revoke calls go through the guard;
// the audit log is read straight from the in-memory ring buffer.
//
// Every grant, revocation and tier choice made here is a person's decision:
// it is saved (permission-decisions.ts) so it outlives the next load, which
// rebuilds the guard from the manifest, and the native ledger is kept to what
// the guard would allow without asking (native gates cannot prompt).
//
// Audit-log identity strategy: the guard returns a fresh array on every
// `getAuditLog()` call. Re-deriving inside `useSyncExternalStore` would
// produce a new snapshot each render and trigger React's "snapshot should
// be cached" infinite loop. We instead key a `useMemo` on a revision counter
// that's bumped whenever the wrapper performs a grant/revoke/request.

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  getPermissionGuard,
  PERMISSION_GROUPS,
  DANGEROUS_PERMISSIONS,
  PERMISSION_DESCRIPTIONS,
  type PermissionAuditEntry,
  type PluginPermissionTier,
} from "@/lib/plugin/security/permission-guard"
import type { PluginPermission } from "@/types/plugin"
import {
  grantPluginPermission,
  revokePluginPermission,
  listPluginPermissions,
  isPluginGatewayAvailable,
} from "@/lib/plugin/core/transport"
import { recordSilentFailure } from "@/lib/plugin/contracts/diagnostics-store"
import { recordRevocation, recordTierDecision } from "@/lib/plugin/security/permission-decisions"

function applyPermissionChange(
  pluginId: string,
  writeHost: () => Promise<unknown>,
  applyLocal: () => void
): void {
  if (!isPluginGatewayAvailable()) {
    applyLocal()
    return
  }
  void writeHost()
    .then(applyLocal)
    .catch((error) => reportNativeSyncFailure(pluginId, error))
}

/**
 * Save a decision after it took effect. A failed write keeps the live
 * decision for this session and is reported: until it is saved, the next
 * load would rebuild the manifest default.
 */
function saveDecision(pluginId: string, save: () => Promise<void>): void {
  void save().catch((error) =>
    recordSilentFailure(
      pluginId,
      {
        site: "permission.saveDecision",
        message: "Failed to save a plugin permission decision; it lasts until the plugin reloads.",
        expected: false,
      },
      error
    )
  )
}

function reportNativeSyncFailure(pluginId: string, error: unknown): void {
  recordSilentFailure(
    pluginId,
    {
      site: "permission.uiHostMutation",
      message: "Failed to synchronize native plugin permissions",
      expected: false,
    },
    error
  )
}

export interface UsePluginPermissions {
  /** All declared groups (filesystem / network / clipboard / …). */
  groups: typeof PERMISSION_GROUPS
  /** Permissions tagged dangerous — UI surfaces them with a warning style. */
  dangerous: typeof DANGEROUS_PERMISSIONS
  /** Static description map keyed by permission id. */
  descriptions: typeof PERMISSION_DESCRIPTIONS
  /** Permissions currently granted to a given plugin. */
  getGranted: (pluginId: string) => PluginPermission[]
  /** All plugin ids that hold a given permission. */
  getHolders: (permission: PluginPermission) => string[]
  /** Latest audit log entries (ring-buffered at 1000 by default). */
  auditLog: PermissionAuditEntry[]
  grant: (
    pluginId: string,
    permission: PluginPermission,
    options?: { grantedBy?: "manifest" | "user" | "system"; expiresIn?: number }
  ) => void
  revoke: (pluginId: string, permission: PluginPermission) => void
  revokeAll: (pluginId: string) => void
  request: (pluginId: string, permission: PluginPermission, reason?: string) => Promise<boolean>
  isDangerous: (permission: PluginPermission) => boolean
  /** Per-(plugin, permission) tier (silent | confirm | forbid). */
  getTier: (pluginId: string, permission: PluginPermission) => PluginPermissionTier
  /** Update the tier for one (plugin, permission). */
  setTier: (pluginId: string, permission: PluginPermission, tier: PluginPermissionTier) => void
  /** Every non-default tier row for a plugin. */
  getTiersForPlugin: (
    pluginId: string
  ) => Array<{ permission: PluginPermission; tier: PluginPermissionTier }>
}

export function usePluginPermissions(): UsePluginPermissions {
  const guard = getPermissionGuard()
  const [revision, setRevision] = useState(0)
  const bump = useCallback(() => setRevision((r) => r + 1), [])

  // Memoized snapshot keyed on revision — the array identity stays stable
  // until a grant / revoke / request bumps the counter.
  const auditLog = useMemo<PermissionAuditEntry[]>(
    () => guard.getAuditLog({ limit: 200 }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [guard, revision]
  )

  const getGranted = useCallback(
    (pluginId: string) => guard.getPluginPermissions(pluginId),
    [guard]
  )
  const getHolders = useCallback(
    (permission: PluginPermission) => guard.getAllPluginsWithPermission(permission),
    [guard]
  )
  const grant = useCallback(
    (
      pluginId: string,
      permission: PluginPermission,
      options?: {
        grantedBy?: "manifest" | "user" | "system"
        expiresIn?: number
      }
    ) => {
      guard.assertGrantAllowed(options?.grantedBy)
      applyPermissionChange(
        pluginId,
        () =>
          grantPluginPermission(
            pluginId,
            permission,
            options?.grantedBy ?? "user",
            options?.expiresIn ? new Date(Date.now() + options.expiresIn).toISOString() : undefined
          ),
        () => {
          guard.grant(pluginId, permission, options)
          bump()
          saveDecision(pluginId, () => recordRevocation(pluginId, [permission], false))
        }
      )
    },
    [guard, bump]
  )
  const revoke = useCallback(
    (pluginId: string, permission: PluginPermission) => {
      applyPermissionChange(
        pluginId,
        () => revokePluginPermission(pluginId, permission),
        () => {
          guard.revoke(pluginId, permission)
          bump()
          saveDecision(pluginId, () => recordRevocation(pluginId, [permission], true))
        }
      )
    },
    [guard, bump]
  )
  const revokeAll = useCallback(
    (pluginId: string) => {
      const revoked = new Set<PluginPermission>(guard.getPluginPermissions(pluginId))
      applyPermissionChange(
        pluginId,
        async () => {
          for (const permission of await listPluginPermissions(pluginId)) {
            revoked.add(permission as PluginPermission)
          }
          await Promise.all(
            [...revoked].map((permission) => revokePluginPermission(pluginId, permission))
          )
        },
        () => {
          guard.revokeAll(pluginId)
          bump()
          saveDecision(pluginId, () => recordRevocation(pluginId, [...revoked], true))
        }
      )
    },
    [guard, bump]
  )
  const request = useCallback(
    async (pluginId: string, permission: PluginPermission, reason?: string) => {
      const alreadyGranted = guard.check(pluginId, permission)
      const result = await guard.request(pluginId, permission, reason)
      if (result && !alreadyGranted && isPluginGatewayAvailable()) {
        try {
          await grantPluginPermission(pluginId, permission, "user")
        } catch (error) {
          guard.revoke(pluginId, permission)
          reportNativeSyncFailure(pluginId, error)
          bump()
          return false
        }
      }
      bump()
      return result
    },
    [guard, bump]
  )
  const isDangerous = useCallback(
    (permission: PluginPermission) => guard.isDangerousPermission(permission),
    [guard]
  )

  // Changes may come from another mounted permissions view, the manager, or
  // background plugin API checks. Keep every consumer's derived grants, tiers,
  // and audit log synchronized — coalescing high-frequency audit check events
  // to at most one React re-render per animation frame.
  useEffect(() => guard.subscribeTierChanges(bump), [guard, bump])
  useEffect(() => guard.subscribePermissionChanges(bump), [guard, bump])
  useEffect(() => {
    let handle: number | ReturnType<typeof setTimeout> | null = null
    let usedRaf = false
    const schedule = () => {
      if (handle !== null) return
      if (typeof requestAnimationFrame === "function") {
        usedRaf = true
        handle = requestAnimationFrame(() => {
          handle = null
          bump()
        })
      } else {
        usedRaf = false
        handle = setTimeout(() => {
          handle = null
          bump()
        }, 16)
      }
    }
    const off = guard.subscribeAuditLog(schedule)
    return () => {
      off()
      if (handle !== null) {
        if (usedRaf && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(handle as number)
        } else {
          clearTimeout(handle as ReturnType<typeof setTimeout>)
        }
        handle = null
      }
    }
  }, [guard, bump])

  const getTier = useCallback(
    (pluginId: string, permission: PluginPermission) => guard.getTier(pluginId, permission),
    [guard]
  )
  const setTier = useCallback(
    (pluginId: string, permission: PluginPermission, tier: PluginPermissionTier) => {
      guard.setTier(pluginId, permission, tier)
      // bump() happens via subscribeTierChanges; explicit call avoids a
      // one-render lag for the caller that just wrote.
      bump()
      saveDecision(pluginId, () => recordTierDecision(pluginId, permission, tier))
      if (!isPluginGatewayAvailable()) return
      // The native ledger holds a permission only at the silent tier: a gate
      // there cannot ask, so "ask" and "forbid" withdraw it.
      const holds =
        tier === "silent" &&
        !guard.isRevoked(pluginId, permission) &&
        guard.getPluginPermissions(pluginId).includes(permission)
      void (
        holds
          ? grantPluginPermission(pluginId, permission, "user")
          : revokePluginPermission(pluginId, permission)
      ).catch((error) => reportNativeSyncFailure(pluginId, error))
    },
    [guard, bump]
  )
  const getTiersForPlugin = useCallback(
    (pluginId: string) => guard.getTiersForPlugin(pluginId),
    [guard]
  )

  return useMemo(
    () => ({
      groups: PERMISSION_GROUPS,
      dangerous: DANGEROUS_PERMISSIONS,
      descriptions: PERMISSION_DESCRIPTIONS,
      getGranted,
      getHolders,
      auditLog,
      grant,
      revoke,
      revokeAll,
      request,
      isDangerous,
      getTier,
      setTier,
      getTiersForPlugin,
    }),
    [
      auditLog,
      getGranted,
      getHolders,
      grant,
      revoke,
      revokeAll,
      request,
      isDangerous,
      getTier,
      setTier,
      getTiersForPlugin,
    ]
  )
}
