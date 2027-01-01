import { z } from "zod"

import { resolveCurrentCollabContext } from "@/lib/collab/runtime-client"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import { markSharedLinkRevoked, SharedLinkChangedError } from "@/lib/db/shared-links"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import { shareBaseUrlFor, type ShareEndpoint } from "./config"
import { ShareOwnerSyncError, ShareRequestError } from "./client"
import { readShareResponseError } from "./blobs"

export type OrganizationShareEndpoint = ShareEndpoint & {
  organization: NonNullable<ShareEndpoint["organization"]>
}

export async function resolveOrganizationShareEndpoint(): Promise<OrganizationShareEndpoint | null> {
  const scope = captureDatabaseScope()
  const context = await resolveCurrentCollabContext()
  if (!context) return null
  const baseUrl = shareBaseUrlFor((await getSettings()).shareUrl)
  scope.assertActive()
  if (!URL.canParse(baseUrl) || new URL(context.client.baseUrl).origin !== new URL(baseUrl).origin)
    return null
  const { client, orgId, userId, localAccountId } = context
  return {
    baseUrl,
    uploadSecret: "",
    organization: {
      orgId,
      request: async (path, init) => {
        scope.assertActive()
        const [active, settings] = await Promise.all([resolveCurrentCollabContext(), getSettings()])
        scope.assertActive()
        if (
          active?.localAccountId !== localAccountId ||
          active.orgId !== orgId ||
          active.userId !== userId ||
          active.client.baseUrl !== client.baseUrl ||
          shareBaseUrlFor(settings.shareUrl) !== baseUrl
        )
          throw new SharedLinkChangedError()
        const response = await client.requestShare({ orgId, userId }, baseUrl, path, init, () =>
          scope.assertActive()
        )
        scope.assertActive()
        return response
      },
    },
  }
}

const codeSchema = z.string().regex(/^[a-zA-Z0-9_-]+$/)
const pageSchema = z.object({
  shares: z.array(
    z.object({
      code: codeSchema,
      createdAt: z.number().int(),
      expiresAt: z.number().int().optional(),
      maxViews: z.number().int().positive().optional(),
      viewCount: z.number().int().nonnegative(),
      creatorUserId: z.string().optional(),
    })
  ),
  nextCursor: z.string().min(1).max(4096).optional(),
  partial: z.boolean().optional(),
  failedCodes: z.array(codeSchema).optional(),
})
export type OrganizationSharePage = z.infer<typeof pageSchema>

function listPath(endpoint: OrganizationShareEndpoint) {
  return "/v1/orgs/" + encodeURIComponent(endpoint.organization.orgId) + "/shares"
}

export async function listOrganizationShares(
  endpoint: OrganizationShareEndpoint,
  cursor?: string
): Promise<OrganizationSharePage> {
  const params = new URLSearchParams({ limit: "50" })
  if (cursor) params.set("cursor", cursor)
  const res = await endpoint.organization.request(listPath(endpoint) + "?" + params.toString(), {
    method: "GET",
    cache: "no-store",
  })
  if (!res.ok) throw new ShareRequestError(res.status, await readShareResponseError(res))
  const page = pageSchema.parse(await res.json())
  if (cursor && page.nextCursor === cursor)
    throw new ShareRequestError(502, "Share list cursor did not advance")
  return page
}

export async function revokeOrganizationShare(
  endpoint: OrganizationShareEndpoint,
  code: string
): Promise<void> {
  const scope = captureDatabaseScope()
  const stored = await getDb().sharedLinks.where("code").equals(code).first()
  scope.assertActive()
  const res = await endpoint.organization.request(
    listPath(endpoint) + "/" + codeSchema.parse(code),
    { method: "DELETE" }
  )
  if (res.status !== 200 || (await res.json().catch(() => null))?.ok !== true)
    throw new ShareRequestError(res.status, "Organization revocation was not confirmed")
  if (
    stored?.orgId !== endpoint.organization.orgId ||
    stored.url.split("#")[0] !== endpoint.baseUrl + "/share/view?c=" + code
  )
    return
  try {
    const result = await markSharedLinkRevoked(code, scope, stored.id)
    if (result === "revoked" && !stored.publication && scope.isActive())
      void getPluginEventHooks().dispatchShareLinkRevoke(code)
  } catch (error) {
    throw new ShareOwnerSyncError("revoked", error)
  }
}
