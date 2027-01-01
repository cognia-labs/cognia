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
  SharedLinkSummary,
} from "@cognia/plugin-contract/lib/db/shared-links"
export type {
  SharedLinkFileSummary,
  SharedLinkRow,
  SharedLinkSummary,
} from "@cognia/plugin-contract/lib/db/shared-links"

const secretStore = createKeyringStore("share-links")

export function hasPersistentShareStorage(): boolean {
  return secretStore.isPersistent?.() === true
}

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
      ...(partial.orgId ? { orgId: partial.orgId } : {}),
      ...(partial.publication ? { publication: partial.publication } : {}),
      ...(partial.revokePending ? { revokePending: true } : {}),
      ...(partial.renewal ? { renewal: partial.renewal } : {}),
      ...(partial.remoteState ? { remoteState: partial.remoteState } : {}),
      ...(partial.viewCount !== undefined ? { viewCount: partial.viewCount } : {}),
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

export function canOpenSharedLink(row: SharedLinkSummary | SharedLinkRow, now: number): boolean {
  return (
    !row.revoked &&
    !row.publication &&
    !row.revokePending &&
    !row.remoteState &&
    (row.expiresAt === undefined || row.expiresAt > now)
  )
}

/** Every conversation a link's snapshot was made from. */
export function sharedLinkSessionIds(
  row: Pick<SharedLinkSummary, "sessionId" | "sessionIds">
): string[] {
  return [...new Set([...(row.sessionId ? [row.sessionId] : []), ...(row.sessionIds ?? [])])]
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
  before?: Pick<SharedLinkRow, "createdAt" | "id">
}): Promise<SharedLinkSummary[]> {
  const links = getDb().sharedLinks
  const before = opts?.before
  const matching = (
    before ? links.where("createdAt").belowOrEqual(before.createdAt) : links.orderBy("createdAt")
  )
    .reverse()
    .filter(
      (row) =>
        (!before || row.createdAt < before.createdAt || row.id < before.id) &&
        matchesSharedLink(row, opts)
    )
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
    where: (row) => sharedLinkSessionIds(row).includes(sessionId),
  })
}

export async function getSharedLinkByCode(
  code: string,
  where?: SharedLinkFilter
): Promise<SharedLinkRow | undefined> {
  const scope = captureDatabaseScope()
  const row = await getDb().sharedLinks.where("code").equals(code).first()
  return row && (!where || where(summarizeSharedLink(row)))
    ? hydrateSharedLink(row, scope)
    : undefined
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
    await db.sharedLinks.update(row.id, {
      revoked: true,
      revokePending: undefined,
      renewal: undefined,
      publication: undefined,
    })
    return "revoked" as const
  })
}

export class SharedLinkChangedError extends Error {
  constructor() {
    super("The share no longer matches the managed record")
    this.name = "SharedLinkChangedError"
  }
}

export async function editSharedLink(
  code: string,
  rowId: string | undefined,
  scope: DatabaseScopeSnapshot,
  change: (row: SharedLinkRow) => void
): Promise<SharedLinkRow> {
  scope.assertActive()
  const db = getDb()
  return db.transaction("rw", db.sharedLinks, async () => {
    const row = await db.sharedLinks.where("code").equals(code).first()
    scope.assertActive()
    if (!row || (rowId !== undefined && rowId !== row.id) || row.revoked) {
      throw new SharedLinkChangedError()
    }
    change(row)
    await db.sharedLinks.put(row)
    return row
  })
}

export async function updateSharedLinkExpiry(
  code: string,
  expiresAt: number | undefined,
  scope = captureDatabaseScope(),
  rowId?: string,
  target?: number
): Promise<boolean> {
  let increased = false
  await editSharedLink(code, rowId, scope, (row) => {
    if (expiresAt !== undefined && expiresAt > (row.expiresAt ?? 0)) {
      row.expiresAt = expiresAt
      increased = true
    }
    if (
      row.renewal &&
      (target === row.renewal.expiresAt ||
        (expiresAt !== undefined && row.renewal.expiresAt <= expiresAt))
    )
      delete row.renewal
  })
  return increased
}

/** Whether someone may still read the share, as far as this device was told. */
export function mayStillBeActive(
  row: SharedLinkRow | SharedLinkSummary,
  now = Date.now()
): boolean {
  return (
    !row.revoked &&
    row.remoteState !== "unavailable" &&
    Boolean(
      row.renewal ||
      row.publication ||
      row.revokePending ||
      row.expiresAt === undefined ||
      row.expiresAt > now
    )
  )
}

export async function deleteSharedLink(
  code: string,
  scope?: DatabaseScopeSnapshot,
  rowId?: string,
  onlyInactive = false
): Promise<void> {
  const activeScope = scope ?? captureDatabaseScope()
  activeScope.assertActive()
  const db = getDb()
  const row = await db.transaction("rw", db.sharedLinks, async () => {
    const current = await db.sharedLinks.where("code").equals(code).first()
    activeScope.assertActive()
    if (!current || (rowId && rowId !== current.id)) return
    if (onlyInactive && mayStillBeActive(current)) throw new SharedLinkChangedError()
    await db.sharedLinks.delete(current.id)
    return current
  })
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
  const expired = await db.transaction("rw", db.sharedLinks, async () => {
    const rows = await db.sharedLinks
      .where("expiresAt")
      .belowOrEqual(now)
      .and((row) => !row.renewal && !row.revokePending && !row.publication)
      .toArray()
    if (!activeScope.isActive()) return []
    if (rows.length) await db.sharedLinks.bulkDelete(rows.map((row) => row.id))
    return rows
  })
  if (activeScope.isActive()) await Promise.all(expired.map(deleteSharedLinkSecrets))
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
