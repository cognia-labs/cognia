/**
 * The share links a conversation was shared through, for its delete
 * (ADR-0222 §10).
 *
 * A snapshot share is an independent encrypted copy: deleting the
 * conversation leaves it working, and My Shares then reads "from a deleted
 * conversation". The delete confirms offer to revoke them in the same step,
 * which this module answers: the links made on this device from these
 * conversations that still work, and revoking them.
 */

import { listSharedLinkSummaries, type SharedLinkSummary } from "@/lib/db/shared-links"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { runWithConcurrency } from "@/lib/plugin/core/concurrency"
import { revokeShareLink } from "@/lib/share/client"

/** Links made from any of `sessionIds` that are neither revoked nor expired. */
export async function listLiveShareLinksForSessions(
  sessionIds: readonly string[],
  now: number = Date.now()
): Promise<SharedLinkSummary[]> {
  if (sessionIds.length === 0) return []
  const wanted = new Set(sessionIds)
  return listSharedLinkSummaries({
    where: (row) =>
      !row.publication &&
      row.remoteState !== "unavailable" &&
      ((row.sessionId !== undefined && wanted.has(row.sessionId)) ||
        (row.sessionIds?.some((id) => wanted.has(id)) ?? false)) &&
      (row.expiresAt === undefined || Math.max(row.expiresAt, row.renewal?.expiresAt ?? 0) > now),
  })
}

export interface RevokeSessionLinksResult {
  revoked: number
  failed: number
}

/**
 * Revoke every live link made from `sessionIds`. Each link is revoked on its
 * own: one the server refuses (offline, another endpoint) is counted, and
 * the rest still go.
 */
export async function revokeShareLinksForSessions(
  sessionIds: readonly string[],
  revoke?: (code: string) => Promise<void>
): Promise<RevokeSessionLinksResult> {
  const scope = captureDatabaseScope()
  const links = await listLiveShareLinksForSessions(sessionIds)
  scope.assertActive()
  if (links.length) {
    const db = getDb()
    await db.sharedLinks
      .where("id")
      .anyOf(links.map((link) => link.id))
      .and((row) => !row.revoked)
      .modify((row) => {
        scope.assertActive()
        row.revokePending = true
      })
  }
  return revokeQueued(links, scope, revoke)
}

export async function retryPendingShareRevocations(
  revoke?: (code: string) => Promise<void>
): Promise<RevokeSessionLinksResult> {
  const scope = captureDatabaseScope()
  const links = await listSharedLinkSummaries({ where: (row) => row.revokePending === true })
  return revokeQueued(links, scope, revoke)
}

async function revokeQueued(
  links: readonly SharedLinkSummary[],
  scope: DatabaseScopeSnapshot,
  revoke?: (code: string) => Promise<void>
): Promise<RevokeSessionLinksResult> {
  let failed = 0
  await runWithConcurrency(links, 4, async (link) => {
    try {
      scope.assertActive()
      if (revoke) await revoke(link.code)
      else await revokeShareLink(link.code, undefined, undefined, { retry: true, rowId: link.id })
    } catch {
      failed++
    }
  })
  return { revoked: links.length - failed, failed }
}
