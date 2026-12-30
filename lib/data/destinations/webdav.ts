// Upload an encrypted backup snapshot to a WebDAV server.
//
// Layout on the server (under the configured collection):
//   cognia-backup-<iso>-owner-<hash>.enc.cbk — immutable, timestamped history
//   latest.enc.cbk                           — overwritten each run; O(1)
//                                              restore + the target the startup
//                                              "remote is newer" check PROPFINDs.
//
// Retention prunes the copies this account wrote from this device down to the
// user's `retainCount` (shared with the local auto-backup schedule). Another
// device's copies, files somebody renamed or added, and `latest.enc.cbk` stay.

import { getSettings } from "@/lib/db/settings"
import { makeWebDavClient } from "@/lib/webdav/config"
import { tagOfKnownContent } from "@/lib/webdav/content-tag"
import { isStrongEntityTag, sameEntityTag } from "@/lib/webdav/entity-tag"
import { WebDavAuthError, WebDavConflictError, WebDavError } from "@/lib/webdav/errors"
import { backupOwner } from "@/lib/data/backup-owner"
import { encryptBackupPackage } from "@/lib/data/crypto"
import {
  applyBackupRetention,
  readBackupInterval,
  type IntervalBackupPermit,
} from "@/lib/data/backup-interval"
import { loggers } from "@cognia/logging"
import type { BackupPackageV3 } from "@/lib/data/types"

const log = loggers.export
export const LATEST_POINTER = "latest.enc.cbk"
/** Anything that may be restored. Retention goes by `expiredSnapshots`. */
export const SNAPSHOT_RE = /^cognia-backup-.*\.enc\.cbk$/
const OWNED_SNAPSHOT_RE =
  /^cognia-backup-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-owner-([a-f0-9]{64})\.enc\.cbk$/

export interface SnapshotMeta {
  /** Name of the remote file, from `webdavSnapshotName`. */
  filename: string
  /** ISO timestamp from the package manifest. */
  exportedAt: string
  sizeBytes: number
}

export type WebDavUploadResult =
  | { ok: true; remotePath: string; etag?: string }
  | { ok: false; error: string; conflict?: boolean; uploadUncertain?: true }

export interface WebDavUploadOptions {
  /** Skip the ETag pre-check and overwrite `latest.enc.cbk` unconditionally. */
  forceOverwrite?: boolean
  intervalPermit?: IntervalBackupPermit
}

/**
 * Remote filename of a snapshot: when it was exported and who wrote it. The
 * destination may be shared with other accounts and devices, so without a
 * device id the name claims no owner, and retention never deletes the file.
 */
export function webdavSnapshotName(exportedAt: string, deviceId?: string): string {
  // `2026-05-30T12:30:00.000Z` → `cognia-backup-2026-05-30T12-30-00-000Z…`
  const stamp = exportedAt.replace(/[:.]/g, "-")
  return `cognia-backup-${stamp}${deviceId ? `-owner-${backupOwner(deviceId)}` : ""}.enc.cbk`
}

/**
 * What retention may delete once `uploaded` is stored: older snapshots with
 * exactly the name its owner gives them. The one just uploaded counts as the
 * newest, whatever the clock said.
 */
export function expiredSnapshots<T extends { name: string }>(
  entries: readonly T[],
  uploaded: string,
  retain: number
): T[] {
  const owner = OWNED_SNAPSHOT_RE.exec(uploaded)?.[2]
  if (!owner) return []
  return entries
    .flatMap((entry) => {
      const [, stamp, writer] = OWNED_SNAPSHOT_RE.exec(entry.name) ?? []
      return stamp && writer === owner && entry.name !== uploaded ? [{ entry, stamp }] : []
    })
    .sort((a, b) => (a.stamp < b.stamp ? 1 : -1))
    .slice(retain - 1)
    .map(({ entry }) => entry)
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

export async function uploadSnapshotToWebDav(
  envelopeJson: string,
  meta: SnapshotMeta,
  assertActive: () => void = () => undefined,
  opts: WebDavUploadOptions = {}
): Promise<WebDavUploadResult> {
  assertActive()
  const made = await makeWebDavClient({ permit: opts.intervalPermit })
  const beforeWrite = async () => {
    if (opts.intervalPermit) await readBackupInterval(opts.intervalPermit)
    assertActive()
  }
  assertActive()
  if (!made) return { ok: false, error: "WebDAV sync is not configured." }
  const { client, config } = made
  let write: "pending" | "requested" | "stored" = "pending"

  try {
    await beforeWrite()
    await client.ensureCollection(config.remoteDir)
    assertActive()

    const latestPath = `${config.remoteDir}/${LATEST_POINTER}`
    const settings = await getSettings().catch(() => undefined)
    assertActive()
    const expectedEtag = settings?.webdavSync?.lastRemoteEtag

    // What `latest.enc.cbk` is now: absent (a 404), present with an entity
    // tag, or unknown (PROPFIND failed, or no ETag came back).
    let remoteLatest: RemoteLatest = { state: "unknown" }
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
      // The version this device last saw still guards the write.
      if (expectedEtag) remoteLatest = { state: "tagged", etag: expectedEtag }
    }
    if (
      !opts.forceOverwrite &&
      expectedEtag &&
      remoteLatest.state === "tagged" &&
      !sameEntityTag(remoteLatest.etag, expectedEtag)
    ) {
      return {
        ok: false,
        conflict: true,
        error:
          "Remote WebDAV snapshot changed on another device since last sync (ETag mismatch). Restore or review the newer remote backup before uploading.",
      }
    }

    const snapshotPath = `${config.remoteDir}/${meta.filename}`
    await beforeWrite()
    write = "requested"
    await client.putFile(snapshotPath, envelopeJson)
    write = "stored"
    assertActive()
    const writtenEtag = await writeLatest(client, {
      snapshotPath,
      latestPath,
      envelopeJson,
      remoteLatest,
      forceOverwrite: opts.forceOverwrite === true,
      assertActive,
      beforeWrite,
    })

    assertActive()
    const nextEtag =
      writtenEtag ??
      (await tagOfKnownContent(client, latestPath, envelopeJson).catch(() => undefined))

    await pruneSnapshots(client, config.remoteDir, meta.filename, assertActive, opts.intervalPermit)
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
      ...((write === "stored" ||
        (write === "requested" && !(err instanceof WebDavError && err.status > 0))) && {
        uploadUncertain: true as const,
      }),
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
 *
 * `If-Match` never holds for a weak tag. A server that offers no strong one
 * cannot guard the write, so `latest` is looked at again right before it.
 *
 * Resolves with the entity tag the server gave the version written here.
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
    beforeWrite,
  }: {
    snapshotPath: string
    latestPath: string
    envelopeJson: string
    remoteLatest: RemoteLatest
    forceOverwrite: boolean
    assertActive: () => void
    beforeWrite: () => Promise<void>
  }
): Promise<string | undefined> {
  let ifMatch = remoteLatest.state === "tagged" ? remoteLatest.etag : undefined
  if (ifMatch && !isStrongEntityTag(ifMatch) && !forceOverwrite) {
    const current = (await client.stat(latestPath))?.etag
    assertActive()
    if (!current || !sameEntityTag(current, ifMatch)) {
      throw new WebDavConflictError("WebDAV latest snapshot changed during the upload", 412)
    }
    ifMatch = isStrongEntityTag(current) ? current : undefined
  }
  const precondition = forceOverwrite
    ? undefined
    : remoteLatest.state === "absent"
      ? ({ ifNoneMatch: "*" } as const)
      : ifMatch
        ? { ifMatch }
        : undefined
  const canCopy = forceOverwrite || remoteLatest.state === "absent"
  if (canCopy) {
    await beforeWrite()
    try {
      await client.copyFile(snapshotPath, latestPath, { overwrite: forceOverwrite })
      return undefined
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
  await beforeWrite()
  return (await client.putFile(latestPath, envelopeJson, precondition)).etag
}

async function pruneSnapshots(
  client: NonNullable<Awaited<ReturnType<typeof makeWebDavClient>>>["client"],
  remoteDir: string,
  uploaded: string,
  assertActive: () => void,
  intervalPermit?: IntervalBackupPermit
): Promise<void> {
  try {
    assertActive()
    const entries = await client.propfindList(remoteDir)
    const files = entries.filter((entry) => !entry.isCollection)
    await applyBackupRetention(
      (retain) => expiredSnapshots(files, uploaded, retain),
      async (stale) => {
        try {
          assertActive()
          await client.deleteFile(`${remoteDir}/${stale.name}`)
        } catch {
          // Best-effort; a failed prune doesn't fail the upload.
        }
      },
      intervalPermit
    )
  } catch {
    // Listing failed — non-fatal, the snapshot is already uploaded.
  }
}
