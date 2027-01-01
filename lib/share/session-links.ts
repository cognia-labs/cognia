/**
 * The share links a conversation was shared through, for its delete
 * (ADR-0222 §10).
 *
 * A snapshot share is an independent encrypted copy: deleting the
 * conversation leaves it working, and My Shares then reads "from a deleted
 * conversation". The delete confirms offer to revoke them in the same step,
 * which this module answers: the links made on this device from these
 * conversations that may still work, and revoking the ones picked.
 */

import {
  listSharedLinkSummaries,
  sharedLinkSessionIds,
  type SharedLinkSummary,
} from "@/lib/db/shared-links"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { runWithConcurrency } from "@/lib/plugin/core/concurrency"
import { revokeShareLink, ShareOwnerSyncError } from "@/lib/share/client"

/** Links made from any of `sessionIds` that someone may still be able to open. */
export async function listLiveShareLinksForSessions(
  sessionIds: readonly string[],
  now: number = Date.now()
): Promise<SharedLinkSummary[]> {
  if (sessionIds.length === 0) return []
  const wanted = new Set(sessionIds)
  return listSharedLinkSummaries({
    where: (row) =>
      // A draft was never readable. One whose publication went unanswered may be.
      row.publication !== "draft" &&
      row.remoteState !== "unavailable" &&
      sharedLinkSessionIds(row).some((id) => wanted.has(id)) &&
      (row.expiresAt === undefined || Math.max(row.expiresAt, row.renewal?.expiresAt ?? 0) > now),
  })
}

type RevokeLink = (link: SharedLinkSummary) => Promise<void>

export interface ShareLinkRevocation {
  link: SharedLinkSummary
  /** False when the share server did not confirm it; the link stays queued in My Shares. */
  revoked: boolean
}

/**
 * Revoke exactly these links. They are queued on disk before the first request,
 * so what a restart or a failure leaves is still known, and each is answered for
 * on its own.
 */
export async function revokeShareLinks(
  linkIds: readonly string[],
  revoke?: RevokeLink
): Promise<ShareLinkRevocation[]> {
  if (linkIds.length === 0) return []
  const scope = captureDatabaseScope()
  await getDb()
    .sharedLinks.where("id")
    .anyOf([...linkIds])
    .and((row) => !row.revoked)
    .modify((row) => {
      scope.assertActive()
      row.revokePending = true
    })
  const wanted = new Set(linkIds)
  return revokeQueued(scope, (row) => wanted.has(row.id), revoke)
}

/** Send the revocations nobody has confirmed yet again, and nothing else. */
export async function retryPendingShareRevocations(
  revoke?: RevokeLink
): Promise<ShareLinkRevocation[]> {
  return revokeQueued(captureDatabaseScope(), () => true, revoke)
}

async function revokeQueued(
  scope: DatabaseScopeSnapshot,
  wanted: (row: SharedLinkSummary) => boolean,
  revoke: RevokeLink = (link) =>
    revokeShareLink(link.code, undefined, undefined, { retry: true, rowId: link.id })
): Promise<ShareLinkRevocation[]> {
  const links = await listSharedLinkSummaries({
    where: (row) => row.revokePending === true && wanted(row),
  })
  const results: ShareLinkRevocation[] = []
  await runWithConcurrency(links, 4, async (link, index) => {
    let revoked = true
    try {
      scope.assertActive()
      await revoke(link)
    } catch (error) {
      // The server revoked it, and only this device's record of that is missing.
      revoked = error instanceof ShareOwnerSyncError && error.remote === "revoked"
    }
    results[index] = { link, revoked }
  })
  return results
}
