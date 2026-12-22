/**
 * Plugin Share API (`ctx.share`) — create / revoke / inspect the app's
 * zero-knowledge public share links (ADR-0037) from a plugin.
 *
 * Wraps the owner-side `lib/share/client.ts` service + the local Dexie
 * mirror (`lib/db/shared-links.ts`). The encryption key never leaves the
 * client — `create` returns the full URL (with the `#k=` fragment); the
 * worker only ever stores the opaque encrypted envelope.
 *
 * SAFETY: `create`/`revoke`/`delete` mutate public state — creating a link
 * publishes (encrypted) data to the external share worker, so they need
 * `share:create` (a `DANGEROUS` permission: outward-facing egress).
 * Listing the local mirror + reading owner stats is `share:read`.
 */

import { createShareLink, revokeShareLink, getShareStats } from "@/lib/share/client"
import { listSharedLinks, getSharedLinkByCode, deleteSharedLink } from "@/lib/db/shared-links"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import { assertPersonalSink, personalSinkContextForRun } from "@/lib/execution/personal-sink"
import type { PluginShareAPI } from "@cognia/plugin-contract/lib/plugin/api/share-api"
export type { PluginShareAPI } from "@cognia/plugin-contract/lib/plugin/api/share-api"

const shareOwnerByCode = new Map<string, string>()

const pluginOwnerScope = (pluginId: string) => `plugin:${pluginId}`

async function isShareOwnedByPlugin(pluginId: string, code: string): Promise<boolean> {
  if (shareOwnerByCode.get(code) === pluginId) return true
  // Fallback to durable Dexie `ownerScope` so plugin-owned shares remain
  // manageable across app restarts without requiring a schema migration.
  const row = await getSharedLinkByCode(code)
  if (row?.ownerScope === pluginOwnerScope(pluginId)) {
    shareOwnerByCode.set(code, pluginId)
    return true
  }
  return false
}

async function assertShareOwnership(
  pluginId: string,
  code: string,
  op: "revoke" | "delete" | "read stats for"
): Promise<void> {
  if (!(await isShareOwnedByPlugin(pluginId, code))) {
    throw new Error(
      `Plugin "${pluginId}" cannot ${op} share link "${code}" — link is not owned by this plugin`
    )
  }
}

/** Test-only reset for share ownership tracking. */
export function __resetShareApiOwnershipForTesting(): void {
  shareOwnerByCode.clear()
}

/**
 * Create the Share API for a plugin. `list`/`getByCode`/`getStats` need
 * `share:read`; `create`/`revoke`/`delete` need `share:create`.
 * Ownership is enforced per `pluginId` both in-memory and via the durable
 * `SharedLinkRow.ownerScope` field in Dexie so plugins only manage shares they
 * created (including across app restarts).
 */
export function createShareAPI(pluginId: string): PluginShareAPI {
  const scope = pluginOwnerScope(pluginId)
  const api: PluginShareAPI = {
    create: async (input) => {
      const source = pluginExecutionContext(pluginId) ?? {}
      await assertPersonalSink(
        personalSinkContextForRun(source, "plugin invocation unavailable"),
        { kind: "unknown", label: "public share" },
        // Plugins may supply file streams as well as JSON; the exact outbound
        // bytes are not available at this boundary, so no disclosure is possible.
        undefined,
        { kind: "public-share", pluginId }
      )
      const created = await createShareLink({ ...input, ownerScope: scope }, undefined, source)
      if (created?.code) {
        shareOwnerByCode.set(created.code, pluginId)
      }
      return created
    },
    revoke: async (code) => {
      await assertShareOwnership(pluginId, code, "revoke")
      return revokeShareLink(code, undefined, pluginExecutionContext(pluginId))
    },
    list: async (opts) => {
      return listSharedLinks({
        includeRevoked: opts?.includeRevoked,
        where: (row) => shareOwnerByCode.get(row.code) === pluginId || row.ownerScope === scope,
      })
    },
    getByCode: async (code) => {
      const row = await getSharedLinkByCode(code)
      if (!row) return null
      if (shareOwnerByCode.get(code) !== pluginId && row.ownerScope !== scope) return null
      return row
    },
    getStats: async (code) => {
      await assertShareOwnership(pluginId, code, "read stats for")
      return getShareStats(code, undefined, pluginExecutionContext(pluginId))
    },
    delete: async (code) => {
      await assertShareOwnership(pluginId, code, "delete")
      await deleteSharedLink(code)
      shareOwnerByCode.delete(code)
    },
  }

  return createGuardedAPI(
    pluginId,
    api,
    {
      list: "share:read",
      getByCode: "share:read",
      getStats: "share:read",
      create: "share:create",
      revoke: "share:create",
      delete: "share:create",
    },
    { egressMethods: ["create", "revoke", "getStats"] }
  )
}
