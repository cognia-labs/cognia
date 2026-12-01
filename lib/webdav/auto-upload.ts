// Unattended WebDAV upload decision + trigger. Consumed by the mobile
// autosync provider (resume / network-recovery events) — desktop scheduled
// uploads keep piggybacking on the backup scheduler's 30-minute tick.
//
// The dirty check is a cheap proxy, not a full table diff: we compare the
// last upload stamp (`webdavSync.lastSyncAt`) against the freshest of
// `AppSettings.updatedAt` (bumped on every settings write, including
// companion-sync merges) and the newest successful backup-history row. That
// catches the common "used the app since the last upload" case without
// scanning Dexie; deep data-only changes that touch neither signal are
// swept up by the next minimum-interval upload anyway.

import { withBackupLock } from "@/lib/data/backup-write-lock"
import { getLatestSuccessful } from "@/lib/db/backup-history"
import { getDb } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"

import {
  getSyncPassphrase,
  hasSyncPassphrase,
  loadPersistedSyncPassphrase,
} from "./passphrase-cache"
import { runWebDavSyncNow } from "./sync-now"

/** Hard floor between unattended uploads — resume/online bursts must not
 * re-encrypt the full package every few seconds. */
export const MIN_AUTO_SYNC_INTERVAL_MS = 5 * 60 * 1000

const DATA_ACTIVITY_PROBES: ReadonlyArray<{ table: string; index: string }> = [
  { table: "sessions", index: "updatedAt" },
  { table: "messages", index: "createdAt" },
  { table: "memories", index: "updatedAt" },
  { table: "workflows", index: "updatedAt" },
  { table: "projects", index: "updatedAt" },
]

/**
 * O(1) index-key probe for the freshest local data mutation across core
 * user-authored tables. Reading `.keys()` bypasses content decryption on
 * encrypted tables (`request.values === false`). Returns 0 when Dexie is
 * unavailable or not open (e.g. unit tests mocking only settings/history).
 */
async function latestLocalDataActivityAt(): Promise<number> {
  try {
    const db = getDb()
    if (!db.isOpen()) return 0
    let maxTs = 0
    for (const { table, index } of DATA_ACTIVITY_PROBES) {
      const store = (db as unknown as Record<string, unknown>)[table] as
        | {
            orderBy: (idx: string) => {
              reverse: () => { limit: (n: number) => { keys: () => Promise<unknown[]> } }
            }
          }
        | undefined
      if (!store || typeof store.orderBy !== "function") continue
      const keys = await store.orderBy(index).reverse().limit(1).keys()
      const newest = keys[0]
      if (typeof newest === "number" && Number.isFinite(newest) && newest > maxTs) {
        maxTs = newest
      }
    }
    return maxTs
  } catch {
    return 0
  }
}

export interface AutoUploadInputs {
  /** `webdavSync.enabled` */
  enabled: boolean
  /** Session cache holds a (possibly hydrated) passphrase. */
  hasPassphrase: boolean
  /** Epoch ms of the last successful upload, null when never uploaded. */
  lastSyncAtMs: number | null
  /** Epoch ms of the freshest local-change proxy, null when unknown. */
  lastLocalChangeAtMs: number | null
  nowMs: number
  minIntervalMs?: number
}

/** Pure decision: upload only when enabled + unlocked + interval elapsed +
 * (never uploaded, or local changes postdate the last upload). */
export function shouldAutoUpload(i: AutoUploadInputs): boolean {
  if (!i.enabled || !i.hasPassphrase) return false
  const min = i.minIntervalMs ?? MIN_AUTO_SYNC_INTERVAL_MS
  if (i.lastSyncAtMs === null) return true
  if (i.nowMs - i.lastSyncAtMs < min) return false
  if (i.lastLocalChangeAtMs === null) return false
  return i.lastLocalChangeAtMs > i.lastSyncAtMs
}

export type AutoUploadOutcome =
  | { ran: false; reason: "disabled" | "locked" | "fresh" }
  | { ran: true; ok: boolean; error?: string }

/**
 * Evaluate the dirty check and, when due, run the shared sync-now pipeline
 * with an "auto" history row. Hydrates the persisted passphrase first so a
 * cold app start can still upload unattended (opt-in). Never throws.
 */
export async function maybeAutoUploadNow(nowMs: number = Date.now()): Promise<AutoUploadOutcome> {
  let dbKey = "default"
  try {
    dbKey = getDb().name || "default"
  } catch {
    dbKey = "default"
  }
  return withBackupLock(`auto-upload:${dbKey}`, () => maybeAutoUploadNowLocked(nowMs))
}

async function maybeAutoUploadNowLocked(nowMs: number): Promise<AutoUploadOutcome> {
  try {
    const settings = await getSettings()
    const wd = settings.webdavSync
    if (wd?.enabled !== true) return { ran: false, reason: "disabled" }

    if (!hasSyncPassphrase()) await loadPersistedSyncPassphrase()
    if (!hasSyncPassphrase()) return { ran: false, reason: "locked" }

    const parsed = wd.lastSyncAt ? Date.parse(wd.lastSyncAt) : NaN
    const lastSyncAtMs = Number.isNaN(parsed) ? null : parsed

    // Exclude WebDAV's own backup-history entries: `runRemoteBackupSyncNow`
    // appends a `destination: "webdav"` row *after* `webdavSync.lastSyncAt` is
    // stamped, which previously made `completedAt > lastSyncAt` unconditionally
    // true and re-uploaded the entire database every 5 minutes on idle devices.
    const latest = await getLatestSuccessful("data", { excludeDestination: "webdav" })
    const externalBackupAt =
      latest && latest.destination !== "webdav" ? (latest.completedAt ?? 0) : 0
    const dataActivityAt = await latestLocalDataActivityAt()
    const changeProxy = Math.max(settings.updatedAt ?? 0, externalBackupAt, dataActivityAt)
    const lastLocalChangeAtMs = changeProxy > 0 ? changeProxy : null

    if (
      !shouldAutoUpload({
        enabled: true,
        hasPassphrase: true,
        lastSyncAtMs,
        lastLocalChangeAtMs,
        nowMs,
      })
    ) {
      return { ran: false, reason: "fresh" }
    }

    const result = await runWebDavSyncNow(getSyncPassphrase() ?? "", { historyType: "auto" })
    return result.ok ? { ran: true, ok: true } : { ran: true, ok: false, error: result.error }
  } catch (err) {
    return { ran: true, ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
