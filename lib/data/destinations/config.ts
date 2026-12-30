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
import { GITHUB_DOT_COM } from "@/lib/github/host"
import { lowerHeaders } from "@/lib/utils/headers"
import type { BackupHttpFn } from "./http"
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

type GithubBackupAccount = Parameters<
  typeof import("@/lib/integrations/github-request").openGithubCredential
>[0]

/** The connected GitHub user a backup is written as, or undefined for the other credentials. */
async function githubBackupConnection(
  credential: ResolvedGithubBackupConfig["credential"]
): Promise<GithubBackupAccount | undefined> {
  if (credential.kind !== "auth-session" || credential.providerId !== "github-pat") return undefined
  const { getAuthConnection } = await import("@/lib/db/auth-connections")
  const row = await getAuthConnection(credential.sessionId)
  // Backups only go to github.com; a token of another deployment is worth nothing there.
  if (row?.providerId !== credential.providerId || row.issuer !== GITHUB_DOT_COM.webBaseUrl)
    return undefined
  return { id: row.id, providerId: row.providerId, authSessionId: row.id, connectionId: row.id }
}

/**
 * How requests to GitHub go out. Through a connected account, the account picks
 * the token for each one, respects its waits and learns of a refusal; any other
 * credential is already in the request.
 */
export async function githubBackupHttp(
  config: Pick<ResolvedGithubBackupConfig, "credential" | "owner">,
  http: BackupHttpFn,
  credentialContext?: PersonalCredentialContext
): Promise<BackupHttpFn> {
  const account = await githubBackupConnection(config.credential)
  if (!account) return http
  const { createGithubOctokitFetch } = await import("@/lib/integrations/github-request")
  const send = createGithubOctokitFetch(
    account,
    { credentialContext },
    {
      owner: config.owner,
      host: GITHUB_DOT_COM,
      fetch: async (url, init = {}) => {
        const answer = await http({
          url,
          method: init.method ?? "GET",
          headers: lowerHeaders(new Headers(init.headers)),
          ...(typeof init.body === "string" ? { body: init.body } : {}),
        })
        return new Response(answer.body || null, answer)
      },
    }
  )
  return async ({ url, method, headers, body }) => {
    const response = await send(url, { method, headers, body })
    return {
      status: response.status,
      headers: lowerHeaders(response.headers),
      body: await response.text(),
    }
  }
}

export async function getGithubBackupToken(
  credential: NonNullable<GithubBackupDestinationSettings["credential"]>,
  credentialContext?: PersonalCredentialContext,
  /** Whose repository the backup goes to; a connected account may have a token per owner. */
  owner?: string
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
  if (credential.providerId === "github-pat") {
    const account = await githubBackupConnection(credential)
    if (!account) return null
    const { githubRefusalAnswer, openGithubCredential } =
      await import("@/lib/integrations/github-request")
    try {
      const target = { access: "write" as const, ...(owner ? { owner } : {}) }
      return (await openGithubCredential(account, target, { credentialContext })).token
    } catch (error) {
      // A person has to renew the token or add one for this owner first.
      if (githubRefusalAnswer(error)) return null
      throw error
    }
  }
  // Reuse an existing GitHub App session (ADR-0026 integrations). It mints
  // short-lived installation tokens through the provider's request-credential hook.
  const { getProvider } = await import("@/lib/plugin/auth/auth-provider-registry")
  const provider = getProvider(credential.providerId)
  if (!provider) return null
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
