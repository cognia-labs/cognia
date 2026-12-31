// Local mirror of share links the owner has created. The worker is the source
// of truth for liveness (views / expiry / revocation); this table exists so the
// "My Shares" panel can list links, re-copy the full URL (which embeds the
// decryption key — only this device ever holds it), and drive revoke actions.
//
// `revoked` is a boolean, which IndexedDB doesn't index reliably, so it stays
// out of the index and is filtered in-memory (the v12 promptPresets precedent).

import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "./schema"
import { createKeyringStore } from "@/lib/credentials/keyring-store"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { NamedLockError, withNamedLock } from "@/lib/locks/named-lock"
import { sha256Hex } from "@cognia/plugin-contract/lib/share/hash"
import type {
  SharedLinkRow,
  SharedLinkSecretRefs,
} from "@cognia/plugin-contract/lib/db/shared-links"
export type {
  SharedLinkFileSummary,
  SharedLinkRow,
} from "@cognia/plugin-contract/lib/db/shared-links"

const secretStore = createKeyringStore("share-links")

function newId(): string {
  return "sl_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

function newMigrationToken(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID()
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

/** Insert (or replace) the local mirror row for a created share. */
export async function recordSharedLink(
  partial: Omit<SharedLinkRow, "id" | "revoked"> & { id?: string; revoked?: boolean },
  scope?: DatabaseScopeSnapshot
): Promise<SharedLinkRow> {
  const activeScope = scope ?? captureDatabaseScope()
  activeScope.assertActive()
  const id = partial.id ?? newId()
  const { baseUrl, fragment } = splitShareUrl(partial.url)
  const secretRefs: SharedLinkSecretRefs = {}
  const savedRefs: string[] = []
  const rollbackIfSameScope = async () => {
    if (!activeScope.isActive() || savedRefs.length === 0) return
    await Promise.all(savedRefs.map((ref) => secretStore.delete(ref).catch(() => undefined)))
  }
  try {
    if (fragment) {
      activeScope.assertActive()
      secretRefs.urlFragment = `${id}:url-fragment`
      await secretStore.save(secretRefs.urlFragment, fragment)
      savedRefs.push(secretRefs.urlFragment)
    }
    if (partial.ownerToken) {
      activeScope.assertActive()
      secretRefs.ownerToken = `${id}:owner-token`
      await secretStore.save(secretRefs.ownerToken, partial.ownerToken)
      savedRefs.push(secretRefs.ownerToken)
    }
    const row: SharedLinkRow = {
      id,
      code: partial.code,
      kind: partial.kind,
      title: partial.title,
      ownerScope: partial.ownerScope,
      url: baseUrl,
      createdAt: partial.createdAt,
      expiresAt: partial.expiresAt,
      maxViews: partial.maxViews,
      burnAfterRead: partial.burnAfterRead,
      hasPassphrase: partial.hasPassphrase,
      secretRefs: Object.keys(secretRefs).length > 0 ? secretRefs : undefined,
      revoked: partial.revoked ?? false,
      ...(partial.files && partial.files.length > 0 ? { files: partial.files } : {}),
      ...(partial.hasFiles ? { hasFiles: true } : {}),
      ...(partial.sessionId ? { sessionId: partial.sessionId } : {}),
      ...(partial.sessionIds && partial.sessionIds.length > 0
        ? { sessionIds: [...new Set(partial.sessionIds)] }
        : {}),
    }
    activeScope.assertActive()
    await getDb().sharedLinks.put(row)
    return publicSharedLink(row, partial.url, partial.ownerToken)
  } catch (error) {
    await rollbackIfSameScope()
    throw error
  }
}

/** What a list needs to know about a link: everything but its secrets. */
export type SharedLinkSummary = Omit<SharedLinkRow, "url" | "ownerToken" | "secretRefs"> & {
  /** The viewer address without the `#k=` key, so it cannot open the share. */
  publicUrl: string
}

/** The stored row alone: `where` cannot see the secrets kept in the keyring. */
type SharedLinkFilter = (row: SharedLinkSummary) => boolean

/**
 * Newest-first list without secrets. It never touches the keyring, so its cost
 * does not grow with how many links exist; one link's full URL comes from
 * `getSharedLinkByCode`, when the user copies or opens it.
 */
export async function listSharedLinkSummaries(opts?: {
  includeRevoked?: boolean
  where?: SharedLinkFilter
  limit?: number
}): Promise<SharedLinkSummary[]> {
  const matching = getDb()
    .sharedLinks.orderBy("createdAt")
    .reverse()
    .filter((row) => matchesSharedLink(row, opts))
  const rows = await (opts?.limit === undefined ? matching : matching.limit(opts.limit)).toArray()
  return rows.map(summarizeSharedLink)
}

/**
 * Newest-first list with each link's secrets, one or two keyring reads per row.
 * Narrow it with `where`, which is applied before any secret is read.
 */
export async function listSharedLinks(opts?: {
  includeRevoked?: boolean
  where?: SharedLinkFilter
}): Promise<SharedLinkRow[]> {
  const scope = captureDatabaseScope()
  const rows = await getDb()
    .sharedLinks.orderBy("createdAt")
    .reverse()
    .filter((row) => matchesSharedLink(row, opts))
    .toArray()
  return Promise.all(rows.map((row) => hydrateSharedLink(row, scope)))
}

function matchesSharedLink(
  row: SharedLinkRow,
  opts?: { includeRevoked?: boolean; where?: SharedLinkFilter }
): boolean {
  if (row.revoked && !opts?.includeRevoked) return false
  return opts?.where ? opts.where(summarizeSharedLink(row)) : true
}

function summarizeSharedLink(row: SharedLinkRow): SharedLinkSummary {
  const { url, ownerToken: _ownerToken, secretRefs: _secretRefs, ...summary } = row
  return { ...summary, publicUrl: splitShareUrl(url).baseUrl }
}

/**
 * Links made from one conversation, newest first. `sessionId` is not indexed —
 * the table holds one row per link the owner made, so a scan is cheap and
 * keeps the schema version where it is.
 */
export async function listSharedLinksForSession(
  sessionId: string,
  opts?: { includeRevoked?: boolean }
): Promise<SharedLinkSummary[]> {
  return listSharedLinkSummaries({
    ...opts,
    where: (row) => row.sessionId === sessionId || Boolean(row.sessionIds?.includes(sessionId)),
  })
}

export async function getSharedLinkByCode(code: string): Promise<SharedLinkRow | undefined> {
  const scope = captureDatabaseScope()
  const row = await getDb().sharedLinks.where("code").equals(code).first()
  return row ? hydrateSharedLink(row, scope) : undefined
}

// DELETE returns 204 for both removed and already absent direct links. Keep
// a bounded account-local history without creating entries in My Shares.
const DIRECT_REVOKE_HISTORY = 256
const runtimeRevokes = new WeakMap<
  ReturnType<typeof getDb>,
  { digests: string[]; pending: string[] }
>()

export async function recordDirectRevoke(
  scope: DatabaseScopeSnapshot,
  endpoint: string,
  code: string
) {
  scope.assertActive()
  const db = getDb()
  const key = `cognia-account-${getActiveAccountId()}:direct-share-revocations`
  const digest = await sha256Hex(JSON.stringify([scope.databaseName, endpoint, code]))
  const remember = (stored?: string[]) => {
    scope.assertActive()
    const previous = runtimeRevokes.get(db)
    const known = previous?.digests.includes(digest) || stored?.includes(digest)
    const pending = [...new Set([digest, ...(previous?.pending ?? [])])].slice(
      0,
      DIRECT_REVOKE_HISTORY
    )
    const history = {
      digests: [...new Set([...pending, ...(stored ?? previous?.digests ?? [])])].slice(
        0,
        DIRECT_REVOKE_HISTORY
      ),
      pending,
    }
    runtimeRevokes.set(db, history)
    return { history, result: known ? ("already-revoked" as const) : ("revoked" as const) }
  }

  let result: "revoked" | "already-revoked" | undefined
  try {
    const storage = typeof window === "undefined" ? undefined : window.localStorage
    if (!storage) return remember().result
    await withNamedLock(key, async () => {
      const raw = storage.getItem(key)
      const entry = remember(raw?.split("\n") ?? [])
      result = entry.result
      const next = entry.history.digests.join("\n")
      if (next !== raw) storage.setItem(key, next)
      entry.history.pending = []
    })
  } catch (error) {
    // The server already accepted DELETE. Keep unsaved receipts in this
    // database session and merge them under the lock on the next success.
    if (!(error instanceof DOMException || error instanceof NamedLockError)) throw error
  }
  return result ?? remember().result
}

/** Revoke the same mirror row whose owner credentials were used for DELETE. */
export async function markSharedLinkRevoked(
  code: string,
  scope = captureDatabaseScope(),
  rowId?: string
): Promise<"revoked" | "already-revoked" | "missing"> {
  scope.assertActive()
  const db = getDb()
  return db.transaction("rw", db.sharedLinks, async () => {
    const row = await db.sharedLinks.where("code").equals(code).first()
    if (!row || (rowId && row.id !== rowId)) return "missing" as const
    if (row.revoked) return "already-revoked" as const
    await db.sharedLinks.update(row.id, { revoked: true })
    return "revoked" as const
  })
}

/** Update the local mirror's cached expiry after a successful worker renew. */
export async function updateSharedLinkExpiry(
  code: string,
  expiresAt: number,
  scope?: DatabaseScopeSnapshot
): Promise<void> {
  scope?.assertActive()
  await getDb().sharedLinks.where("code").equals(code).modify({ expiresAt })
}

export async function deleteSharedLink(code: string, scope?: DatabaseScopeSnapshot): Promise<void> {
  const activeScope = scope ?? captureDatabaseScope()
  activeScope.assertActive()
  const row = await getDb().sharedLinks.where("code").equals(code).first()
  activeScope.assertActive()
  await getDb().sharedLinks.where("code").equals(code).delete()
  if (row && activeScope.isActive()) await deleteSharedLinkSecrets(row)
}

/** Drop rows whose `expiresAt` is in the past. Returns the number removed. */
export async function pruneExpiredSharedLinks(
  now = Date.now(),
  scope?: DatabaseScopeSnapshot
): Promise<number> {
  const activeScope = scope ?? captureDatabaseScope()
  activeScope.assertActive()
  const db = getDb()
  const expired = await db.sharedLinks.where("expiresAt").below(now).toArray()
  if (!activeScope.isActive()) return 0
  if (expired.length > 0) {
    await db.sharedLinks.bulkDelete(expired.map((row) => row.id))
    if (activeScope.isActive()) {
      await Promise.all(expired.map(deleteSharedLinkSecrets))
    }
  }
  return expired.length
}

function splitShareUrl(url: string): { baseUrl: string; fragment: string } {
  const hash = url.indexOf("#")
  return hash === -1
    ? { baseUrl: url, fragment: "" }
    : { baseUrl: url.slice(0, hash), fragment: url.slice(hash) }
}

async function cleanupUnreferencedSavedRefs(
  rowId: string,
  savedRefs: readonly string[],
  activeScope: DatabaseScopeSnapshot
): Promise<void> {
  if (!activeScope.isActive() || savedRefs.length === 0) return
  let latest: SharedLinkRow | undefined
  try {
    latest = await getDb().sharedLinks.get(rowId)
  } catch {
    // IndexedDB read failure does not prove the row is absent; preserve saved
    // secrets rather than risking deletion of committed credentials.
    return
  }
  if (!activeScope.isActive()) return
  const stillReferenced = new Set(
    [latest?.secretRefs?.urlFragment, latest?.secretRefs?.ownerToken].filter((ref): ref is string =>
      Boolean(ref)
    )
  )
  await Promise.all(
    savedRefs
      .filter((ref) => !stillReferenced.has(ref))
      .map((ref) => secretStore.delete(ref).catch(() => undefined))
  )
}

async function hydrateSharedLink(
  row: SharedLinkRow,
  scope?: DatabaseScopeSnapshot
): Promise<SharedLinkRow> {
  const activeScope = scope ?? captureDatabaseScope()
  if (!row.secretRefs) {
    const legacy = splitShareUrl(row.url)
    if (
      (legacy.fragment || row.ownerToken) &&
      secretStore.isPersistent?.() &&
      activeScope.isActive()
    ) {
      // Durable migration is write-first and idempotent. Each attempt writes
      // under its own unique ref keys so a failing or losing concurrent reader
      // can clean up its own uncommitted refs without racing against another
      // reader's pending or committed migration.
      const migrationToken = newMigrationToken()
      const secretRefs: SharedLinkSecretRefs = {}
      const savedRefs: string[] = []
      try {
        if (legacy.fragment) {
          if (!activeScope.isActive()) return publicSharedLink(row, row.url, row.ownerToken)
          secretRefs.urlFragment = `${row.id}:${migrationToken}:url-fragment`
          await secretStore.save(secretRefs.urlFragment, legacy.fragment)
          savedRefs.push(secretRefs.urlFragment)
        }
        if (row.ownerToken) {
          if (!activeScope.isActive()) return publicSharedLink(row, row.url, row.ownerToken)
          secretRefs.ownerToken = `${row.id}:${migrationToken}:owner-token`
          await secretStore.save(secretRefs.ownerToken, row.ownerToken)
          savedRefs.push(secretRefs.ownerToken)
        }
        if (!activeScope.isActive()) {
          return publicSharedLink(row, row.url, row.ownerToken)
        }
        // Patch only secret-storage columns on rows that still have no
        // `secretRefs`. Using `put(migrated)` with the pre-await `row` snapshot
        // would clobber concurrent `revoked` / `expiresAt` updates or resurrect
        // a concurrently deleted row.
        const modified = await getDb()
          .sharedLinks.where("id")
          .equals(row.id)
          .and((current) => !current.secretRefs)
          .modify((current) => {
            current.url = legacy.baseUrl
            delete current.ownerToken
            current.secretRefs = secretRefs
          })
        if (modified === 0) {
          // Row was deleted or migrated by another caller while we awaited
          // keyring writes; only remove our own refs if nothing references them.
          await cleanupUnreferencedSavedRefs(row.id, savedRefs, activeScope)
        }
      } catch {
        // Preserve secrets if IndexedDB cannot confirm they are unreferenced.
        await cleanupUnreferencedSavedRefs(row.id, savedRefs, activeScope)
      }
    }
    return publicSharedLink(row, row.url, row.ownerToken)
  }

  if (!activeScope.isActive()) {
    return publicSharedLink(row, row.url, undefined)
  }
  const [fragment, ownerToken] = await Promise.all([
    row.secretRefs.urlFragment ? secretStore.load(row.secretRefs.urlFragment) : null,
    row.secretRefs.ownerToken ? secretStore.load(row.secretRefs.ownerToken) : null,
  ])
  return publicSharedLink(row, row.url + (fragment ?? ""), ownerToken ?? undefined)
}

function publicSharedLink(row: SharedLinkRow, url: string, ownerToken?: string): SharedLinkRow {
  const { secretRefs: _secretRefs, ...publicRow } = row
  return { ...publicRow, url, ownerToken }
}

async function deleteSharedLinkSecrets(row: SharedLinkRow): Promise<void> {
  await Promise.all(
    [row.secretRefs?.urlFragment, row.secretRefs?.ownerToken]
      .filter((ref): ref is string => Boolean(ref))
      .map((ref) => secretStore.delete(ref))
  )
}
