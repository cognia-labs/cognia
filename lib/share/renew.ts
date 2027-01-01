import { captureDatabaseScope } from "@/lib/db/schema"
import {
  editSharedLink,
  SharedLinkChangedError,
  updateSharedLinkExpiry,
} from "@/lib/db/shared-links"
import {
  runPersonalEgressOperation,
  type PersonalEgressContext,
} from "@/lib/execution/personal-egress"
import {
  FILE_SHARING_TTL_PRESETS_SECONDS,
  loadEffectiveFileSharingPolicy,
} from "@/lib/filespace/policy"
import { assertFileShareRenewalAllowed, sharedLinkCarriesFiles } from "@/lib/filespace/share-files"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"

import { readShareResponseError } from "./blobs"
import { discoverShareService } from "./capabilities"
import {
  getShareStats,
  resolveShareOwnerRequest,
  ShareOwnerSyncError,
  ShareRequestError,
} from "./client"
import type { ShareEndpoint } from "./config"

export type ShareRenewalOption = { ttlSeconds: number; expiresAt: number }

export async function loadShareRenewalOptions(
  code: string,
  rowId?: string
): Promise<ShareRenewalOption[]> {
  const scope = captureDatabaseScope()
  const { baseUrl, row } = await resolveShareOwnerRequest(code)
  scope.assertActive()
  if (rowId && row?.id !== rowId) throw new SharedLinkChangedError()
  if (!row?.expiresAt || row.revoked || row.publication || row.revokePending || row.remoteState)
    return []
  const service = await discoverShareService(baseUrl)
  let maximum = service.maxTtlSeconds
  if (sharedLinkCarriesFiles(row)) {
    const { policy } = await loadEffectiveFileSharingPolicy({ refreshOrg: true })
    if (!policy.allowPublicSnapshots) return []
    maximum = Math.min(maximum, policy.maxSnapshotTtlSeconds)
  }
  scope.assertActive()
  const now = service.serverTime ?? Date.now()
  let expiresAt = row.expiresAt
  if (row.renewal) {
    const pending = row.renewal
    if (pending.ttlSeconds <= maximum && pending.expiresAt > now) return [pending]
    const stats = await getShareStats(code, undefined, undefined, row.id)
    scope.assertActive()
    if (stats?.state !== "active" || stats.revoked || !stats.expiresAt) return []
    if (stats.expiresAt < pending.expiresAt) {
      await editSharedLink(code, row.id, scope, (link) => {
        if (link.renewal?.expiresAt === pending.expiresAt) delete link.renewal
      })
    }
    expiresAt = Math.max(expiresAt, stats.expiresAt)
  }
  if (expiresAt <= now) return []
  const remaining = (expiresAt - now) / 1000
  return [...new Set([...FILE_SHARING_TTL_PRESETS_SECONDS, maximum])]
    .filter((ttl) => ttl <= maximum && ttl > remaining)
    .map((ttlSeconds) => ({ ttlSeconds, expiresAt: now + ttlSeconds * 1000 }))
}

/** A retry uses the saved absolute deadline. No change returns undefined. */
export async function extendShareLink(
  code: string,
  option: number | ShareRenewalOption,
  endpoint?: ShareEndpoint,
  credentialContext?: PersonalEgressContext,
  rowId?: string
): Promise<number | undefined> {
  const ttlSeconds = typeof option === "number" ? option : option.ttlSeconds
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1)
    throw new RangeError("Invalid share renewal lifetime")
  const scope = captureDatabaseScope()
  const { baseUrl, headers, row } = await resolveShareOwnerRequest(code, endpoint)
  scope.assertActive()
  if (rowId && rowId !== row?.id) throw new SharedLinkChangedError()
  await assertFileShareRenewalAllowed(row, ttlSeconds)
  scope.assertActive()
  if (row && (row.revoked || row.publication || row.revokePending || row.remoteState))
    throw new SharedLinkChangedError()
  if (row && !row.expiresAt) return
  const { maxTtlSeconds, serverTime } = await runPersonalEgressOperation(
    credentialContext ?? {},
    () => discoverShareService(baseUrl)
  )
  scope.assertActive()
  if (ttlSeconds > maxTtlSeconds) throw new RangeError("Share renewal exceeds the service limit")
  const until = (serverTime ?? Date.now()) + ttlSeconds * 1000
  let target = {
    ttlSeconds,
    expiresAt: typeof option === "number" ? until : Math.min(until, option.expiresAt),
  }
  if (row?.expiresAt && !row.renewal && row.expiresAt >= target.expiresAt) return
  let newAttempt = false
  if (row) {
    const current = await editSharedLink(code, row.id, scope, (link) => {
      if (
        link.publication ||
        link.revokePending ||
        link.remoteState ||
        (link.renewal && link.renewal.ttlSeconds !== ttlSeconds)
      )
        throw new SharedLinkChangedError()
      if (!link.renewal && link.expiresAt && link.expiresAt < target.expiresAt) {
        link.renewal = target
        newAttempt = true
      }
    })
    if (!current.renewal) return
    target = current.renewal
  }
  scope.assertActive()
  const res = await runPersonalEgressOperation(credentialContext ?? {}, () =>
    proxyFetch(baseUrl + "/v1/share/" + encodeURIComponent(code), {
      method: "PATCH",
      headers,
      body: JSON.stringify(target),
      redirect: "error",
    })
  )
  if (!res.ok) {
    if (row && newAttempt && [400, 401, 403, 413, 422].includes(res.status)) {
      await editSharedLink(code, row.id, scope, (link) => {
        if (link.renewal?.expiresAt === target.expiresAt) delete link.renewal
      })
    }
    throw new ShareRequestError(res.status, await readShareResponseError(res))
  }
  const { expiresAt } = (await res.json()) as { expiresAt?: number }
  if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= 0))
    throw new ShareRequestError(502, "Invalid renewal receipt")
  if (!row) return expiresAt
  try {
    const increased = await updateSharedLinkExpiry(code, expiresAt, scope, row.id, target.expiresAt)
    if (increased && expiresAt !== undefined && scope.isActive())
      void getPluginEventHooks().dispatchShareLinkRenew(code, expiresAt)
  } catch (error) {
    if (expiresAt !== undefined && expiresAt > (row.expiresAt ?? 0))
      throw new ShareOwnerSyncError("renewed", error, expiresAt)
    throw error
  }
  return expiresAt !== undefined && expiresAt > (row.expiresAt ?? 0) ? expiresAt : undefined
}
