/**
 * Backup-destination configuration + secrets (spec 2026-08-16, D).
 *
 * Non-secret fields live in `AppSettings.backupDestinations`; secrets live in
 * the host keyring under ONE namespace so a headless Node backend (secret store via
 * the service transport) and the desktop (OS keyring) share the same code:
 *
 *   backup-destinations / github-token                 — GitHub PAT (keyring credential mode)
 * Google credentials and legacy migration belong exclusively to the Rust Host.
 *
 * `convex` stays in the `BackupDestination` enum only so persisted rows keep
 * type-checking; it is DEPRECATED — it would require the user to deploy
 * Cognia-supplied functions into their own Convex project, which is not a
 * backup destination a product can promise.
 */

import type {
  BackupDestinationsSettings,
  GithubBackupDestinationSettings,
  GoogleDriveBackupDestinationSettings,
} from "@cognia/agent-config-types"
import type { BackupDestination } from "@/types/scheduler"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { getDb } from "@/lib/db/schema"
import { createKeyringStore, type KeyringStore } from "@/lib/credentials/keyring-store"
import {
  admitPersonalCredential,
  LOCAL_PERSON,
  PersonalCredentialRefusedError,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"

export const BACKUP_DESTINATION_KEYRING_NAMESPACE = "backup-destinations"
export const GITHUB_TOKEN_KEY = "github-token"

export const DEFAULT_GITHUB_BACKUP_PATH = "cognia-backups"
export const DEFAULT_GOOGLE_DRIVE_FOLDER_NAME = "Cognia Backups"

/** Destinations kept in the enum for persisted rows but no longer offered. */
export const DEPRECATED_BACKUP_DESTINATIONS: readonly BackupDestination[] = Object.freeze([
  "convex",
] as const)

export function isDeprecatedBackupDestination(destination: string | undefined): boolean {
  return (DEPRECATED_BACKUP_DESTINATIONS as readonly string[]).includes(destination ?? "")
}

let storeOverride: KeyringStore | null = null

/** Test seam: replace the keyring store. */
export function __setBackupDestinationSecretStoreForTesting(store: KeyringStore | null): void {
  storeOverride = store
}

export function backupDestinationSecrets(): KeyringStore {
  return storeOverride ?? createKeyringStore(BACKUP_DESTINATION_KEYRING_NAMESPACE)
}

export async function getBackupDestinationsSettings(): Promise<BackupDestinationsSettings> {
  try {
    const settings = await getSettings()
    return settings.backupDestinations ?? {}
  } catch {
    return {}
  }
}

export async function updateBackupDestinationsSettings(
  patch:
    | Partial<BackupDestinationsSettings>
    | ((current: BackupDestinationsSettings) => BackupDestinationsSettings),
  assertActive: () => void = () => undefined
): Promise<BackupDestinationsSettings> {
  const db = getDb()
  const saved = await saveSettings(
    (settings) => {
      assertActive()
      const current = settings.backupDestinations ?? {}
      return {
        backupDestinations: typeof patch === "function" ? patch(current) : { ...current, ...patch },
      }
    },
    { scope: { db, assertActive } }
  )
  return saved.backupDestinations ?? {}
}

// ── GitHub ──────────────────────────────────────────────────────────────────

/** Normalised, enabled GitHub config — `null` when disabled/incomplete. */
export interface ResolvedGithubBackupConfig {
  owner: string
  repo: string
  repoFullName: string
  branch?: string
  path: string
  credential: NonNullable<GithubBackupDestinationSettings["credential"]>
}

export function parseRepoFullName(
  input: string | undefined
): { owner: string; repo: string } | null {
  const trimmed = (input ?? "")
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
  const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)$/.exec(trimmed)
  if (!match) return null
  return { owner: match[1], repo: match[2] }
}

export function normalizeGithubPath(input: string | undefined): string {
  const trimmed = (input ?? "").trim().replace(/^\/+|\/+$/g, "")
  if (!trimmed) return DEFAULT_GITHUB_BACKUP_PATH
  if (trimmed.split("/").some((segment) => segment === "." || segment === "..")) {
    return DEFAULT_GITHUB_BACKUP_PATH
  }
  return trimmed
}

export function resolveGithubBackupConfig(
  settings: GithubBackupDestinationSettings | undefined,
  options: { requireEnabled?: boolean } = {}
): ResolvedGithubBackupConfig | null {
  if (!settings) return null
  if ((options.requireEnabled ?? true) && !settings.enabled) return null
  const parsed = parseRepoFullName(settings.repo)
  if (!parsed) return null
  return {
    owner: parsed.owner,
    repo: parsed.repo,
    repoFullName: `${parsed.owner}/${parsed.repo}`,
    branch: settings.branch?.trim() || undefined,
    path: normalizeGithubPath(settings.path),
    credential: settings.credential ?? { kind: "keyring" },
  }
}

export async function getGithubBackupToken(
  credential: NonNullable<GithubBackupDestinationSettings["credential"]>,
  credentialContext?: PersonalCredentialContext
): Promise<string | null> {
  const assertPersonal = async () => {
    const decision = await admitPersonalCredential(credentialContext, {
      source: "github-user",
      person: LOCAL_PERSON,
    })
    if (!decision.ok) throw new PersonalCredentialRefusedError(decision)
  }
  if (credential.kind === "keyring") {
    await assertPersonal()
    return backupDestinationSecrets().load(GITHUB_TOKEN_KEY)
  }
  // Reuse an existing GitHub auth session (built-in github-pat / github-app
  // providers, ADR-0026 integrations). App sessions mint short-lived
  // installation tokens through the provider's request-credential hook.
  const { getProvider } = await import("@/lib/plugin/auth/auth-provider-registry")
  const provider = getProvider(credential.providerId)
  if (!provider) return null
  if (provider.management === "host") {
    const { getConnectionManager } = await import("@/lib/plugin/auth/connection-manager")
    const ref =
      credential.sessionId as import("@cognia/plugin-contract/types/plugin/plugin-auth").AuthConnectionRef
    const manager = getConnectionManager()
    const row = await manager.getConnection(ref)
    if (row.providerId !== credential.providerId) return null
    return (await manager.getCredentials(ref, { credentialContext })).accessToken
  }
  const service =
    credential.providerId === "github-app" &&
    provider.pluginId === null &&
    Boolean(provider.resolveRequestCredential)
  if (!service) await assertPersonal()
  const sessions = await provider.getSessions(undefined, { silent: true })
  const session = sessions.find((s) => s.id === credential.sessionId)
  if (!session) return null
  if (provider.resolveRequestCredential) {
    const resolved = await provider.resolveRequestCredential(session.id, {
      connectorAccountId: session.account.id,
      origin: "https://api.github.com",
    })
    return resolved.accessToken
  }
  return session.accessToken
}

export async function setGithubBackupToken(token: string): Promise<void> {
  const trimmed = token.trim()
  if (!trimmed) throw new Error("GitHub token must not be empty")
  await backupDestinationSecrets().save(GITHUB_TOKEN_KEY, trimmed)
}

export async function clearGithubBackupToken(): Promise<void> {
  await backupDestinationSecrets().delete(GITHUB_TOKEN_KEY)
}

// ── Google Drive ────────────────────────────────────────────────────────────

export interface ResolvedGoogleDriveBackupConfig {
  clientId: string
  folderName: string
  folderId?: string
}

export function resolveGoogleDriveBackupConfig(
  settings: GoogleDriveBackupDestinationSettings | undefined,
  options: { requireEnabled?: boolean } = {}
): ResolvedGoogleDriveBackupConfig | null {
  if (!settings) return null
  if ((options.requireEnabled ?? true) && !settings.enabled) return null
  const clientId = settings.clientId?.trim()
  if (!clientId) return null
  return {
    clientId,
    folderName: settings.folderName?.trim() || DEFAULT_GOOGLE_DRIVE_FOLDER_NAME,
    folderId: settings.folderId?.trim() || undefined,
  }
}

// ── Aggregate readiness (used by the scheduler dialog + host matrix) ────────

export type BackupDestinationReadiness =
  import("@cognia/plugin-contract/types/plugin/plugin-backup-destinations").BackupDestinationReadiness & {
    destination: BackupDestination
    label: string
  }

/** Shared list for scheduling/settings; key readiness is owned by the Host. */
export async function describeBackupDestinationReadiness(
  signal?: AbortSignal,
  credentialContext?: PersonalCredentialContext
): Promise<BackupDestinationReadiness[]> {
  const { listBackupDestinations, readBackupDestinationReadiness } = await import("./index")
  return [
    { destination: "local", label: "local", state: "ready" },
    ...(await Promise.all(
      listBackupDestinations().map(async (entry) => ({
        destination: entry.id,
        label: entry.label,
        ...(await readBackupDestinationReadiness(entry.id, signal, undefined, credentialContext)),
      }))
    )),
  ]
}
