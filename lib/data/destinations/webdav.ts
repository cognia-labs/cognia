// Upload an encrypted backup snapshot to a WebDAV server.
//
// Layout on the server (under the configured collection):
//   cognia-backup-<iso>.enc.cbk   — immutable, timestamped history
//   latest.enc.cbk                — overwritten each run; O(1) restore + the
//                                   target the startup "remote is newer" check
//                                   PROPFINDs.
//
// Retention prunes the timestamped copies down to the user's `retainCount`
// (shared with the local auto-backup schedule); `latest.enc.cbk` is never
// pruned.

import { getSettings } from "@/lib/db/settings"
import { makeWebDavClient } from "@/lib/webdav/config"
import { WebDavAuthError, WebDavConflictError } from "@/lib/webdav/errors"
import { encryptBackupPackage } from "@/lib/data/crypto"
import { loggers } from "@cognia/logging"
import type { BackupPackageV3 } from "@/lib/data/types"

const log = loggers.export
export const LATEST_POINTER = "latest.enc.cbk"
export const SNAPSHOT_RE = /^cognia-backup-.*\.enc\.cbk$/
const DEFAULT_RETAIN = 5

export interface SnapshotMeta {
  /** Local filename hint (unused on the server, kept for history rows). */
  filename: string
  /** ISO timestamp from the package manifest — drives the server filename. */
  exportedAt: string
  sizeBytes: number
}

export type WebDavUploadResult =
  { ok: true; remotePath: string; etag?: string } | { ok: false; error: string; conflict?: boolean }

export interface WebDavUploadOptions {
  /** Skip the ETag pre-check and overwrite `latest.enc.cbk` unconditionally. */
  forceOverwrite?: boolean
}

/** Server filename for a timestamped snapshot, derived from the manifest time. */
export function webdavSnapshotName(exportedAt: string): string {
  // `2026-05-30T12:30:00.000Z` → `cognia-backup-2026-05-30T12-30-00-000Z.enc.cbk`
  const stamp = exportedAt.replace(/[:.]/g, "-")
  return `cognia-backup-${stamp}.enc.cbk`
}

/**
 * Encrypt a serialized package under `passphrase` and return the JSON envelope
 * body ready to write/upload. Single source of truth for the encrypted-envelope
 * manifest shape — shared by every snapshot writer (the cron executor, the
 * interval scheduler, and manual "Sync now") so the envelope format can't drift
 * across paths.
 */
export async function encryptSnapshotBody(
  plaintext: string,
  pkg: BackupPackageV3,
  passphrase: string
): Promise<string> {
  const env = await encryptBackupPackage(plaintext, passphrase, {
    version: pkg.manifest.version,
    schemaVersion: pkg.manifest.schemaVersion,
    traceId: pkg.manifest.traceId,
    exportedAt: pkg.manifest.exportedAt,
    appVersion: pkg.manifest.appVersion,
    backend: pkg.manifest.backend,
    encryption: { enabled: true, format: "encrypted-envelope-v1" },
    // Optional device provenance (generic label, never the raw user agent) —
    // rides cleartext in the envelope so the restore dialog can show it
    // without decrypting.
    ...(pkg.manifest.device ? { device: pkg.manifest.device } : {}),
  })
  return JSON.stringify(env)
}

/** `latest.enc.cbk` before an upload replaces it. */
type RemoteLatest = { state: "absent" } | { state: "tagged"; etag: string } | { state: "unknown" }

export async function resolveRetainCount(): Promise<number> {
  try {
    const settings = await getSettings()
    const n = settings.backupAutoSchedule?.retainCount
    return typeof n === "number" && n > 0 ? n : DEFAULT_RETAIN
  } catch {
    return DEFAULT_RETAIN
  }
}

export async function uploadSnapshotToWebDav(
  envelopeJson: string,
  meta: SnapshotMeta,
  assertActive: () => void = () => undefined,
  opts: WebDavUploadOptions = {}
): Promise<WebDavUploadResult> {
  assertActive()
  const made = await makeWebDavClient()
  assertActive()
  if (!made) return { ok: false, error: "WebDAV sync is not configured." }
  const { client, config } = made

  try {
    await client.ensureCollection(config.remoteDir)
    assertActive()

    const latestPath = `${config.remoteDir}/${LATEST_POINTER}`
    const settings = await getSettings().catch(() => undefined)
    assertActive()
    const expectedEtag = settings?.webdavSync?.lastRemoteEtag

    // What `latest.enc.cbk` is now: absent (a 404), present with an entity
    // tag, or unknown (no PROPFIND, or it failed, or no ETag came back).
    let remoteLatest: RemoteLatest = { state: "unknown" }
    if (typeof client.stat === "function") {
      try {
        const entry = await client.stat(latestPath)
        assertActive()
        remoteLatest = !entry
          ? { state: "absent" }
          : entry.etag
            ? { state: "tagged", etag: entry.etag }
            : { state: "unknown" }
      } catch (statErr) {
        if (statErr instanceof WebDavAuthError) throw statErr
        assertActive()
      }
      if (
        !opts.forceOverwrite &&
        expectedEtag &&
        remoteLatest.state === "tagged" &&
        remoteLatest.etag !== expectedEtag
      ) {
        return {
          ok: false,
          conflict: true,
          error:
            "Remote WebDAV snapshot changed on another device since last sync (ETag mismatch). Restore or review the newer remote backup before uploading.",
        }
      }
    }

    const snapshotName = webdavSnapshotName(meta.exportedAt)
    const snapshotPath = `${config.remoteDir}/${snapshotName}`
    await client.putFile(snapshotPath, envelopeJson)
    assertActive()
    await writeLatest(client, {
      snapshotPath,
      latestPath,
      envelopeJson,
      remoteLatest,
      forceOverwrite: opts.forceOverwrite === true,
      assertActive,
    })

    assertActive()
    let nextEtag: string | undefined
    if (typeof client.stat === "function") {
      nextEtag = (await client.stat(latestPath).catch(() => null))?.etag
    }

    await pruneSnapshots(client, config.remoteDir, assertActive)
    assertActive()

    return { ok: true, remotePath: snapshotPath, ...(nextEtag ? { etag: nextEtag } : {}) }
  } catch (err) {
    assertActive()
    const error = err instanceof Error ? err.message : String(err)
    log.error("webdav_upload_failed", undefined, { error })
    return {
      ok: false,
      error,
      ...(err instanceof WebDavConflictError ? { conflict: true } : {}),
    }
  }
}

/**
 * Point `latest.enc.cbk` at the snapshot just uploaded, without overwriting a
 * newer one another device wrote after the ETag check above.
 *
 * A server-side COPY saves uploading the ciphertext twice, but only its
 * `Overwrite: F` form is a precondition every WebDAV server enforces: an HTTP
 * `If-Match` on COPY tests the source, and the destination's entity tag can
 * only ride RFC 4918's tagged `If` list, which servers implementing part of
 * WebDAV ignore. So COPY runs only where the destination must not exist (or
 * the user chose to overwrite it); replacing a tagged `latest` is a PUT with
 * `If-Match`. A 412 from either surfaces as a conflict.
 */
async function writeLatest(
  client: NonNullable<Awaited<ReturnType<typeof makeWebDavClient>>>["client"],
  {
    snapshotPath,
    latestPath,
    envelopeJson,
    remoteLatest,
    forceOverwrite,
    assertActive,
  }: {
    snapshotPath: string
    latestPath: string
    envelopeJson: string
    remoteLatest: RemoteLatest
    forceOverwrite: boolean
    assertActive: () => void
  }
): Promise<void> {
  const precondition = forceOverwrite
    ? undefined
    : remoteLatest.state === "absent"
      ? ({ ifNoneMatch: "*" } as const)
      : remoteLatest.state === "tagged"
        ? { ifMatch: `"${remoteLatest.etag}"` }
        : undefined
  const canCopy = forceOverwrite || remoteLatest.state === "absent"
  if (canCopy && typeof client.copyFile === "function") {
    try {
      await client.copyFile(snapshotPath, latestPath, { overwrite: forceOverwrite })
      return
    } catch (copyErr) {
      if (copyErr instanceof WebDavAuthError || copyErr instanceof WebDavConflictError) {
        throw copyErr
      }
      assertActive()
      log.warn("webdav_copy_fallback_to_put", {
        error: copyErr instanceof Error ? copyErr.message : String(copyErr),
      })
    }
  }
  assertActive()
  await client.putFile(latestPath, envelopeJson, precondition)
}

async function pruneSnapshots(
  client: NonNullable<Awaited<ReturnType<typeof makeWebDavClient>>>["client"],
  remoteDir: string,
  assertActive: () => void
): Promise<void> {
  const retain = await resolveRetainCount()
  try {
    assertActive()
    const entries = await client.propfindList(remoteDir)
    const snapshots = entries
      .filter((e) => !e.isCollection && e.name !== LATEST_POINTER && SNAPSHOT_RE.test(e.name))
      // Newest first: prefer mtime, fall back to the lexicographic name (the
      // ISO stamp sorts chronologically).
      .sort((a, b) => {
        const am = a.lastModified ?? 0
        const bm = b.lastModified ?? 0
        if (am !== bm) return bm - am
        return a.name < b.name ? 1 : -1
      })

    for (const stale of snapshots.slice(retain)) {
      try {
        assertActive()
        await client.deleteFile(`${remoteDir}/${stale.name}`)
      } catch {
        // Best-effort; a failed prune doesn't fail the upload.
      }
    }
  } catch {
    // Listing failed — non-fatal, the snapshot is already uploaded.
  }
}
