// Download + apply a snapshot from the WebDAV server. Reuses the exact import
// pipeline the file picker uses (`decryptBackupPackage` → `migrateEnvelope` →
// `applyBackupPackage`). Restore is always user-initiated and confirmed.

import { decryptBackupPackage } from "@/lib/data/crypto"
import { migrateEnvelope, isEncryptedEnvelope } from "@/lib/data/migrate"
import { applyBackupPackage } from "@/lib/data/apply-package"
import { saveSettings } from "@/lib/db/settings"
import type { BackupManifestV3, ImportMergeStrategy, ImportSummary } from "@/lib/data/types"
import { makeWebDavClient } from "./config"
import { persistSyncPassphrase, setSyncPassphrase } from "./passphrase-cache"

const LATEST_POINTER = "latest.enc.cbk"
const SNAPSHOT_RE = /^cognia-backup-.*\.enc\.cbk$/

export interface RemoteSnapshot {
  name: string
  /** Full path including the collection prefix — pass to `restoreFromWebDav`. */
  path: string
  lastModified?: number
  size?: number
  isLatestPointer: boolean
}

/** List the backup snapshots present on the server, newest first. */
export async function listRemoteSnapshots(): Promise<RemoteSnapshot[]> {
  const made = await makeWebDavClient()
  if (!made) return []
  const { client, config } = made
  const entries = await client.propfindList(config.remoteDir)
  return entries
    .filter((e) => !e.isCollection && (e.name === LATEST_POINTER || SNAPSHOT_RE.test(e.name)))
    .map((e) => ({
      name: e.name,
      path: `${config.remoteDir}/${e.name}`,
      lastModified: e.lastModified,
      size: e.size,
      isLatestPointer: e.name === LATEST_POINTER,
    }))
    .sort((a, b) => (b.lastModified ?? 0) - (a.lastModified ?? 0))
}

export interface RestoreOptions {
  /** Host UI switches to its non-cancellable local import phase at this boundary. */
  onImportStart?: () => void
  /** Defaults to the `latest.enc.cbk` pointer. */
  path?: string
  passphrase: string
  mergeStrategy: ImportMergeStrategy
  includeSessions?: boolean
  includeApiKey?: boolean
}

export interface RestoreFromWebDavResult {
  summary: ImportSummary
  /**
   * Producing-device provenance from the envelope manifest (cleartext, so
   * available even for pre-decryption display). Absent on pre-2026-06 files.
   */
  sourceDevice?: BackupManifestV3["device"]
}

/**
 * Fetch, decrypt, migrate, and apply a remote snapshot. Throws on a wrong
 * passphrase (WebCrypto `OperationError`) or a tampered file
 * (`IntegrityCheckFailedError`) — callers surface those to the user.
 */
export async function restoreFromWebDav(opts: RestoreOptions): Promise<RestoreFromWebDavResult> {
  const made = await makeWebDavClient()
  if (!made) throw new Error("WebDAV sync is not configured.")
  const { client, config } = made

  const latestPath = `${config.remoteDir}/${LATEST_POINTER}`
  const path = opts.path ?? latestPath
  const raw = await client.getFile(path)

  const result = await restoreBackupCiphertext(raw, opts)

  // Record the current `latest.enc.cbk` ETag when restoring from the latest
  // pointer so subsequent uploads from this device recognize it is caught up.
  if (path === latestPath && typeof client.stat === "function") {
    try {
      const entry = await client.stat(latestPath)
      if (entry?.etag) {
        await saveSettings(
          (current) => ({
            webdavSync: { ...current.webdavSync, lastRemoteEtag: entry.etag },
          }),
          { mirrorToHost: false }
        )
      }
    } catch {
      // Best-effort; restore already committed.
    }
  }

  return result
}

function parseBackupJson(raw: string, message: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error(message)
  }
}

/** Shared trust boundary for WebDAV and contributed destinations. */
export async function restoreBackupCiphertext(
  raw: string,
  opts: RestoreOptions,
  assertActive: () => void = () => undefined
): Promise<RestoreFromWebDavResult> {
  assertActive()
  const parsed = parseBackupJson(raw, "Remote snapshot is not an encrypted backup.")
  if (!isEncryptedEnvelope(parsed)) {
    throw new Error("Remote snapshot is not an encrypted backup.")
  }
  const plaintext = await decryptBackupPackage(parsed, opts.passphrase)
  assertActive()
  const pkg = await migrateEnvelope(
    parseBackupJson(plaintext, "Decrypted backup is not valid JSON.")
  )
  assertActive()

  opts.onImportStart?.()
  assertActive()
  const summary = await applyBackupPackage(pkg, {
    mergeStrategy: opts.mergeStrategy,
    includeSessions: opts.includeSessions ?? true,
    includeApiKey: opts.includeApiKey ?? false,
    retrievalDekPassphrase: opts.passphrase,
  })

  // The passphrase just proved itself — cache it so auto-uploads can fire this
  // session without a second prompt; persist to the keyring when opted in.
  setSyncPassphrase(opts.passphrase)
  await persistSyncPassphrase(opts.passphrase)
  const envelopeDevice = (parsed as { manifest?: { device?: BackupManifestV3["device"] } }).manifest
    ?.device
  return { summary, sourceDevice: envelopeDevice ?? pkg.manifest.device }
}
