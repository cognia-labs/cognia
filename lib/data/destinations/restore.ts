import { getBackupDestination, withBackupDestination, readBackupDestinationBody } from "./index"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { HOST_BACKGROUND } from "@/lib/plugin/core/invocation-identity"
import { captureRestoreTarget } from "@/lib/data/restore-target"
import { restoreBackupCiphertext, type RestoreOptions } from "@/lib/webdav/restore"
import type { BackupDestinationSnapshot } from "@cognia/plugin-contract/types/plugin/plugin-backup-destinations"

export function supportsBackupDestinationRestore(id: string): boolean {
  const entry = getBackupDestination(id)
  return Boolean(entry?.list && entry.download)
}

export async function listBackupDestinationSnapshots(
  id: string,
  signal?: AbortSignal,
  credentialContext?: PersonalCredentialContext
): Promise<BackupDestinationSnapshot[]> {
  const context = { ...(credentialContext ?? HOST_BACKGROUND) }
  return withBackupDestination(
    id,
    signal,
    async (entry, active) => {
      if (!entry.list || !entry.download) throw new Error("Destination restore is unavailable")
      const snapshots = await entry.list(active, context)
      if (
        !Array.isArray(snapshots) ||
        snapshots.some(
          (snapshot) =>
            !snapshot ||
            typeof snapshot.remoteId !== "string" ||
            !snapshot.remoteId ||
            typeof snapshot.label !== "string"
        )
      )
        throw new Error("Invalid backup snapshot list")
      return snapshots.map(({ remoteId, label, createdAt, bytes }) => ({
        remoteId,
        label,
        createdAt,
        bytes,
      }))
    },
    context
  )
}

export async function restoreFromBackupDestination(
  id: string,
  remoteId: string,
  opts: RestoreOptions,
  signal?: AbortSignal,
  credentialContext?: PersonalCredentialContext
) {
  const expectedScope = opts.expectedScope ?? captureRestoreTarget()
  expectedScope.assertActive()
  const context = { ...(credentialContext ?? HOST_BACKGROUND) }
  const raw = await withBackupDestination(
    id,
    signal,
    async (entry, active) => {
      if (!entry.list || !entry.download) throw new Error("Destination restore is unavailable")
      const body = await entry.download(remoteId, active, context)
      active.throwIfAborted()
      const bytes = await readBackupDestinationBody(body, active)
      active.throwIfAborted()
      return new TextDecoder().decode(bytes)
    },
    context
  )
  // The remote read has completed. A user-kept ciphertext copy now belongs to
  // the Host restore flow; disposing its provider cannot race a local commit.
  return restoreBackupCiphertext(raw, { ...opts, expectedScope }, () => signal?.throwIfAborted())
}
