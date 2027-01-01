import { createShareLink, revokeShareLink, getShareStats } from "@/lib/share/client"
import { extendShareLink } from "@/lib/share/renew"
import { captureDatabaseScope } from "@/lib/db/schema"
import {
  listSharedLinks,
  listSharedLinkSummaries,
  getSharedLinkByCode,
  deleteSharedLink,
  mayStillBeActive,
} from "@/lib/db/shared-links"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import { assertPersonalSink, personalSinkContextForRun } from "@/lib/execution/personal-sink"
import {
  PLUGIN_SHARE_KINDS,
  type PluginShareAPI,
} from "@cognia/plugin-contract/lib/plugin/api/share-api"
export type { PluginShareAPI } from "@cognia/plugin-contract/lib/plugin/api/share-api"

export function createShareAPI(pluginId: string): PluginShareAPI {
  const ownerScope = "plugin:" + pluginId

  async function ownedLink(code: string, op: string) {
    const scope = captureDatabaseScope()
    const row = await getSharedLinkByCode(code, (link) => link.ownerScope === ownerScope)
    scope.assertActive()
    if (!row || row.ownerScope !== ownerScope)
      throw new Error(
        'Plugin "' +
          pluginId +
          '" cannot ' +
          op +
          ' share link "' +
          code +
          '" — link is not owned by this plugin'
      )
    return { row, scope }
  }

  async function authorizePublication() {
    const source = pluginExecutionContext(pluginId) ?? {}
    await assertPersonalSink(
      personalSinkContextForRun(source, "plugin invocation unavailable"),
      { kind: "unknown", label: "public share" },
      undefined,
      { kind: "public-share", pluginId }
    )
    return source
  }

  const api: PluginShareAPI = {
    create: async (input) => {
      const scope = captureDatabaseScope()
      const source = await authorizePublication()
      const {
        payload,
        files,
        ttlSeconds,
        maxViews,
        burnAfterRead,
        passphrase,
        hasFiles,
        onProgress,
        signal,
      } = input
      const artifact = { ...payload }
      if (!PLUGIN_SHARE_KINDS.includes(artifact.kind))
        throw new Error("This share kind requires a Host-projected snapshot or is unsupported")
      if (artifact.files !== undefined)
        throw new Error("The Host creates the file manifest from uploaded streams")
      scope.assertActive()
      return createShareLink(
        {
          payload: artifact,
          files,
          ttlSeconds,
          maxViews,
          burnAfterRead,
          passphrase,
          hasFiles,
          onProgress,
          signal,
          ownerScope,
        },
        undefined,
        source
      )
    },
    revoke: async (code) => {
      const { row, scope } = await ownedLink(code, "revoke")
      scope.assertActive()
      return revokeShareLink(code, undefined, pluginExecutionContext(pluginId), {
        rowId: row.id,
        retry: true,
      })
    },
    renew: async (code, ttlSeconds) => {
      const { row, scope } = await ownedLink(code, "renew")
      const source = await authorizePublication()
      scope.assertActive()
      return extendShareLink(code, ttlSeconds, undefined, source, row.id)
    },
    list: async (opts) =>
      listSharedLinks({
        includeRevoked: opts?.includeRevoked,
        where: (row) => row.ownerScope === ownerScope && !row.publication && !row.revokePending,
      }),
    listSummaries: async (opts) => {
      const limit = opts?.limit ?? 50
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw new RangeError("Share page size must be between 1 and 100")
      const rows = await listSharedLinkSummaries({
        limit: limit + 1,
        before: opts?.before,
        includeRevoked: opts?.includeRevoked,
        where: (row) => row.ownerScope === ownerScope,
      })
      if (rows.length <= limit) return { links: rows }
      const { createdAt, id } = rows[limit - 1]
      return { links: rows.slice(0, limit), nextCursor: { createdAt, id } }
    },
    getByCode: async (code) => {
      const row = await getSharedLinkByCode(code, (link) => link.ownerScope === ownerScope)
      return row?.ownerScope === ownerScope && !row.publication && !row.revokePending ? row : null
    },
    getStats: async (code) => {
      const { row, scope } = await ownedLink(code, "read stats for")
      scope.assertActive()
      return getShareStats(code, undefined, pluginExecutionContext(pluginId), row.id)
    },
    delete: async (code) => {
      const { row, scope } = await ownedLink(code, "delete")
      if (mayStillBeActive(row))
        throw new Error(
          'Share link "' +
            code +
            '" may still work, and its record is the only way to revoke it. Revoke it first, or call forgetLocal to leave it open.'
        )
      await deleteSharedLink(code, scope, row.id, true)
    },
    forgetLocal: async (code) => {
      const { row, scope } = await ownedLink(code, "forget")
      await deleteSharedLink(code, scope, row.id)
      return { mayStillWork: mayStillBeActive(row) }
    },
  }

  return createGuardedAPI(
    pluginId,
    api,
    {
      list: "share:read",
      listSummaries: "share:read",
      getByCode: "share:read",
      getStats: "share:read",
      create: "share:create",
      renew: "share:create",
      revoke: "share:create",
      delete: "share:create",
      forgetLocal: "share:create",
    },
    { egressMethods: ["create", "renew", "revoke", "getStats"] }
  )
}
