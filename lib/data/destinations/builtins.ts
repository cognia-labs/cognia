/** Built-ins retain their upload/encryption formats and credential owners. */
import {
  BackupUploadRejected,
  getBackupDestination,
  registerBackupDestination,
  readBackupDestinationBody,
} from "./registry"
import type { AppSettings } from "@cognia/agent-config-types"
import { uploadSnapshotToWebDav } from "./webdav"
import { assertBackupInterval, readBackupInterval } from "@/lib/data/backup-interval"
import {
  getBackupDestinationsSettings,
  getGithubBackupToken,
  resolveGithubBackupConfig,
  resolveGoogleDriveBackupConfig,
} from "./config"
import { googleState } from "@/lib/auth-providers/google/state"
import { resolveGoogleDriveConnection } from "./google-oauth"
import { saveSettings } from "@/lib/db/settings"
import { getDb } from "@/lib/db/schema"
import { resolveWebDavConfig } from "@/lib/webdav/config"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import type { RegisteredBackupDestination } from "./registry"

type BuiltinId = "webdav" | "github" | "googledrive"

function intervalTarget(id: BuiltinId, settings: AppSettings) {
  if (id === "webdav") {
    const target = settings.webdavSync
    return target?.enabled
      ? [target.baseUrl, target.username, target.remoteDir, target.allowInvalidCertificates]
      : undefined
  }
  if (id === "github") {
    const target = settings.backupDestinations?.github
    if (!target?.enabled) return
    const auth = target.credential
    return [
      target.repo,
      target.branch,
      target.path,
      auth?.kind,
      ...(auth?.kind === "auth-session" ? [auth.providerId, auth.sessionId] : []),
    ]
  }
  const target = settings.backupDestinations?.googleDrive
  return target?.enabled
    ? [target.clientId, target.connectionId, target.folderName, target.folderId]
    : undefined
}

function descriptor(id: BuiltinId, label: string): RegisteredBackupDestination {
  return {
    id,
    label,
    intervalEnabled(settings, original = settings) {
      const target = intervalTarget(id, original)
      const current = intervalTarget(id, settings)
      return (
        !!target &&
        !!current &&
        current.length === target.length &&
        target.every((part, i) => current[i] === part)
      )
    },
    async readiness(signal, credentialContext) {
      signal.throwIfAborted()
      if (id === "webdav")
        return (await resolveWebDavConfig())
          ? { state: "ready" }
          : { state: "needs-setup", reasonKey: "webdav" }
      const settings = await getBackupDestinationsSettings()
      if (id === "github") {
        const config = resolveGithubBackupConfig(settings.github)
        if (!config) return { state: "needs-setup", reasonKey: "github" }
        return (await getGithubBackupToken(
          config.credential,
          credentialContext,
          config.repoFullName
        ))
          ? { state: "ready" }
          : { state: "needs-auth", reasonKey: "github" }
      }
      const config = resolveGoogleDriveBackupConfig(settings.googleDrive, { requireEnabled: false })
      if (!config) return { state: "needs-setup", reasonKey: "googledrive" }
      const connection = await resolveGoogleDriveConnection(credentialContext)
      const snapshot = await googleState({ action: "snapshot" }, credentialContext)
      if (
        !snapshot.clients.some(
          (client) => client.clientId === config.clientId && client.hasClientSecret
        )
      )
        return { state: "needs-setup", reasonKey: "googledrive" }
      return connection ? { state: "ready" } : { state: "needs-auth", reasonKey: "googledrive" }
    },
    ...(id === "googledrive"
      ? {
          async list(signal: AbortSignal, credentialContext?: PersonalCredentialContext) {
            return (await import("./google-drive")).listGoogleDriveSnapshots({
              assertActive: () => signal.throwIfAborted(),
              credentialContext,
            })
          },
          async download(
            remoteId: string,
            signal: AbortSignal,
            credentialContext?: PersonalCredentialContext
          ) {
            return (await import("./google-drive")).downloadGoogleDriveSnapshot(remoteId, {
              assertActive: () => signal.throwIfAborted(),
              credentialContext,
            })
          },
        }
      : {}),
    async upload({ body, meta }, signal, assertOwner, credentialContext, intervalPermit) {
      const assertActive = () => {
        signal.throwIfAborted()
        assertOwner?.()
      }
      assertActive()
      const bytes = await readBackupDestinationBody(body, signal)
      const json = new TextDecoder().decode(bytes)
      const snapshot = {
        filename: meta.snapshotId,
        exportedAt: meta.createdAt,
        sizeBytes: meta.bytes,
      }
      const result =
        id === "webdav"
          ? await uploadSnapshotToWebDav(
              json,
              snapshot,
              assertActive,
              ...(intervalPermit ? ([{ intervalPermit }] as const) : [])
            )
          : id === "github"
            ? await (
                await import("./github")
              ).uploadSnapshotToGithub(json, snapshot, {
                assertActive,
                credentialContext,
                intervalPermit,
              })
            : await (
                await import("./google-drive")
              ).uploadSnapshotToGoogleDrive(json, snapshot, {
                assertActive,
                credentialContext,
                intervalPermit,
              })
      assertActive()
      if (!result.ok) {
        if (result.uploadUncertain) throw new Error(result.error)
        if (intervalPermit) await readBackupInterval(intervalPermit)
        throw new BackupUploadRejected(result.error)
      }
      if (id === "webdav") {
        try {
          assertActive()
          await saveSettings(
            (settings) => {
              assertActive()
              assertBackupInterval(settings, intervalPermit)
              const etag = "etag" in result ? result.etag : undefined
              return {
                webdavSync: {
                  ...settings.webdavSync,
                  lastSyncAt: new Date().toISOString(),
                  ...(etag ? { lastRemoteEtag: etag } : {}),
                },
              }
            },
            {
              mirrorToHost: false,
              stampWebDavLastSyncAt: true,
              scope: { db: getDb(), assertActive },
            }
          )
        } catch {
          assertActive()
        }
      }
      return {
        remoteId:
          "fileId" in result && typeof result.fileId === "string"
            ? result.fileId
            : result.remotePath,
        bytes: meta.bytes,
        locationLabel: result.remotePath,
      }
    },
  }
}

// A dependency reload can retain the registry. Keep its entries and active uploads.
for (const [id, label] of [
  ["webdav", "WebDAV"],
  ["github", "GitHub"],
  ["googledrive", "Google Drive"],
] as const) {
  if (!getBackupDestination(id)) registerBackupDestination(descriptor(id, label))
}
