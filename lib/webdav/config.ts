// WebDAV connection config + credential resolution. Mirrors `lib/share/config.ts`:
// non-secret fields (url/user/dir) live in `AppSettings.webdavSync`; the server
// password lives in the OS keyring, never in IndexedDB plaintext.

import type { AppSettings } from "@cognia/agent-config-types"
import { activeDatabaseName, captureDatabaseScope } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import { getSecret, setSecret, clearSecret, type KeyringRef } from "@/lib/keyring"
import { syncSecretRef } from "@/lib/keyring/sync-secrets"
import { createWebDavClient, type WebDavClient } from "./client"

export const DEFAULT_WEBDAV_REMOTE_DIR = "/cognia-backups"

export function webDavPasswordRef(databaseName = activeDatabaseName()): KeyringRef {
  return syncSecretRef("server-password", databaseName)
}

/**
 * Opt-in persisted copy of the zero-knowledge sync passphrase. Only written
 * when `webdavSync.rememberPassphrase === true` (default off → the passphrase
 * stays session-only in `passphrase-cache.ts`). Same keyring namespace as the
 * server password: OS keyring on Tauri, secure storage on Capacitor,
 * auto-key-encrypted IndexedDB on web.
 *
 * Threat model: storing it lets scheduled uploads / restore checks run
 * unattended, but anyone able to unlock this device's keyring can decrypt
 * synced data. The settings toggle's description must say so.
 */
export function webDavPassphraseRef(databaseName = activeDatabaseName()): KeyringRef {
  return syncSecretRef("sync-passphrase", databaseName)
}

/** Fully resolved config — only returned when sync is enabled AND complete. */
export interface WebDavSyncConfig {
  baseUrl: string
  username: string
  remoteDir: string
  password: string
  allowInvalidCertificates: boolean
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "")
}

function normalizeDir(dir: string): string {
  const trimmed = dir.trim().replace(/\/+$/, "")
  if (!trimmed) return DEFAULT_WEBDAV_REMOTE_DIR
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`
}

export interface ResolveWebDavConfigOptions {
  /**
   * When false, skip the `webdavSync.enabled` gate and resolve as long as
   * the connection fields are complete. Used by the subscription-vault sync,
   * which shares the server connection but has its own enable toggle
   * (`webdavSync.subscriptionSyncEnabled`). Default true (data-backup path).
   */
  requireEnabled?: boolean
  permit?: (settings: AppSettings) => boolean
}

/**
 * Resolve the live WebDAV config from settings + keyring. Returns `null` when
 * sync is disabled or any required field (url / username / password) is missing.
 * Throws when the account changes meanwhile.
 */
export async function resolveWebDavConfig(
  opts: ResolveWebDavConfigOptions = {}
): Promise<WebDavSyncConfig | null> {
  const scope = captureDatabaseScope()
  const settings = await getSettings()
  scope.assertActive()
  if (opts.permit && !opts.permit(settings)) return null
  const cfg = settings.webdavSync
  if (opts.requireEnabled !== false && !cfg?.enabled) return null
  if (!cfg) return null

  const baseUrl = normalizeBaseUrl(cfg.baseUrl ?? "")
  const username = (cfg.username ?? "").trim()
  if (!baseUrl || !username) return null

  const password = (await getSecret(webDavPasswordRef(scope.databaseName))) ?? ""
  scope.assertActive()
  if (!password) return null

  return {
    baseUrl,
    username,
    remoteDir: normalizeDir(cfg.remoteDir ?? DEFAULT_WEBDAV_REMOTE_DIR),
    password,
    allowInvalidCertificates: cfg.allowInvalidCertificates ?? false,
  }
}

/** Upsert (or clear, when empty) the WebDAV server password in the keyring. */
export async function setWebDavPassword(password: string): Promise<void> {
  if (password) await setSecret(webDavPasswordRef(), password)
  else await clearSecret(webDavPasswordRef())
}

/** Upsert (or clear, when empty) the persisted sync passphrase in the keyring. */
export async function setStoredSyncPassphrase(
  passphrase: string,
  databaseName?: string
): Promise<void> {
  if (passphrase) await setSecret(webDavPassphraseRef(databaseName), passphrase)
  else await clearSecret(webDavPassphraseRef(databaseName))
}

export async function getStoredSyncPassphrase(databaseName?: string): Promise<string | null> {
  return getSecret(webDavPassphraseRef(databaseName))
}

export async function clearStoredSyncPassphrase(): Promise<void> {
  await clearSecret(webDavPassphraseRef())
}

export async function hasWebDavPassword(): Promise<boolean> {
  return Boolean(await getWebDavPassword())
}

export async function getWebDavPassword(): Promise<string | null> {
  return getSecret(webDavPasswordRef())
}

/**
 * Build a platform-wired client from the resolved config. Returns the client +
 * config (the config carries `remoteDir`, which upload/restore need), or `null`
 * when sync isn't configured. Throws only if the platform transport is
 * unavailable (web).
 */
export async function makeWebDavClient(opts: ResolveWebDavConfigOptions = {}): Promise<{
  client: WebDavClient
  config: WebDavSyncConfig
} | null> {
  const config = await resolveWebDavConfig(opts)
  if (!config) return null
  const client = createWebDavClient(
    { baseUrl: config.baseUrl, username: config.username, password: config.password },
    { trustSelfSigned: config.allowInvalidCertificates }
  )
  return { client, config }
}
