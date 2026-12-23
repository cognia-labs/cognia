// Download + apply a snapshot from the WebDAV server. Reuses the exact import
// pipeline the file picker uses (`decryptBackupPackage` → `migrateEnvelope` →
// `applyBackupPackage`). Restore is always user-initiated and confirmed.

import { decryptBackupPackage } from "@/lib/data/crypto"
import { migrateEnvelope, isEncryptedEnvelope } from "@/lib/data/migrate"
import { applyBackupPackage } from "@/lib/data/apply-package"
import { captureRestoreTarget } from "@/lib/data/restore-target"
import { getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { saveSettings } from "@/lib/db/settings"
import type { BackupManifestV3, ImportMergeStrategy, ImportSummary } from "@/lib/data/types"
import { makeWebDavClient } from "./config"
import { tagOfKnownContent } from "./content-tag"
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
  /**
   * The database and runtime target the snapshot was chosen for. Nothing is
   * written once they are no longer the active ones. Defaults to those active
   * when the restore starts.
   */
  expectedScope?: DatabaseScopeSnapshot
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
  const scope = opts.expectedScope ?? captureRestoreTarget()
  scope.assertActive()
  const db = getDb()
  const made = await makeWebDavClient()
  scope.assertActive()
  if (!made) throw new Error("WebDAV sync is not configured.")
  const { client, config } = made

  const latestPath = `${config.remoteDir}/${LATEST_POINTER}`
  const path = opts.path ?? latestPath
  const file = await client.readFile(path)

  const result = await restoreBackupCiphertext(file.body, { ...opts, expectedScope: scope })

  // This device has caught up with exactly the version it restored. One that
  // another device wrote since then has to stop this device's next upload.
  if (path === latestPath) {
    try {
      const etag = file.etag ?? (await tagOfKnownContent(client, latestPath, file.body))
      if (etag) {
        await saveSettings(
          (current) => ({ webdavSync: { ...current.webdavSync, lastRemoteEtag: etag } }),
          { mirrorToHost: false, scope: { db, assertActive: () => scope.assertActive() } }
        )
      }
    } catch {
      // Best-effort; the restore is committed. The next upload asks again.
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
  assertRunning: () => void = () => undefined
): Promise<RestoreFromWebDavResult> {
  const scope = opts.expectedScope ?? captureRestoreTarget()
  const assertActive = () => {
    assertRunning()
    scope.assertActive()
  }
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
  const summary = await applyBackupPackage(
    pkg,
    {
      mergeStrategy: opts.mergeStrategy,
      includeSessions: opts.includeSessions ?? true,
      includeApiKey: opts.includeApiKey ?? false,
      retrievalDekPassphrase: opts.passphrase,
    },
    { expectedScope: scope }
  )

  // The passphrase just proved itself — cache it so auto-uploads can fire this
  // session without a second prompt; persist to the keyring when opted in.
  setSyncPassphrase(opts.passphrase, scope)
  await persistSyncPassphrase(opts.passphrase, scope)
  const envelopeDevice = (parsed as { manifest?: { device?: BackupManifestV3["device"] } }).manifest
    ?.device
  return { summary, sourceDevice: envelopeDevice ?? pkg.manifest.device }
}
