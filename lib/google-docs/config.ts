import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
/**
 * Google Workspace document connection — settings + secret storage.
 *
 * AppSettings stores client preferences. Rust owns client-keyed secrets and
 * Google lineages; this module consumes metadata without reading credentials.
 */

import type { GoogleDocsProviderSettings } from "@cognia/agent-config-types"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { googleState, subscribeGoogleStateChanged } from "@/lib/auth-providers/google/state"

/**
 * Minimum read scopes for searching, reading bodies, and reading structured
 * comments on Google Docs & Sheets. Existing connections granted these scopes
 * remain valid for read operations without forcing immediate re-authorization.
 */
export const GOOGLE_DOCS_READ_SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/documents.readonly",
  "https://www.googleapis.com/auth/spreadsheets.readonly",
] as const

/** Write scopes required to create/reply/resolve comments and submit Docs suggestions. */
export const GOOGLE_DOCS_WRITE_SCOPES = [
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/spreadsheets",
] as const

/**
 * Default OAuth scopes requested for new and re-authorized Google Workspace
 * document connections:
 *   - `drive.readonly` — list/search files, export a Doc to markdown
 *   - `documents`      — Docs API structured read, comments, and SUGGEST edits
 *   - `spreadsheets`   — per-worksheet values and Sheets comments read/write
 *
 * NOT obtainable through Google's device-code flow (that flow allows only
 * email/profile/openid, drive.appdata and drive.file), which is why this
 * connection uses the installed-app loopback redirect instead.
 */
export const GOOGLE_DOCS_SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/spreadsheets",
] as const

export const GOOGLE_DOCS_SCOPE_STRING = GOOGLE_DOCS_SCOPES.join(" ")

const DRIVE_READ_SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/drive",
]
const DOCS_READ_SCOPES = [
  "https://www.googleapis.com/auth/documents.readonly",
  "https://www.googleapis.com/auth/documents",
]
const SHEETS_READ_SCOPES = [
  "https://www.googleapis.com/auth/spreadsheets.readonly",
  "https://www.googleapis.com/auth/spreadsheets",
]

/** True when a grant satisfies the read requirements for Docs, Sheets, and comments. */
export function hasGoogleDocsReadScopes(scopes: readonly string[]): boolean {
  return (
    DRIVE_READ_SCOPES.some((scope) => scopes.includes(scope)) &&
    DOCS_READ_SCOPES.some((scope) => scopes.includes(scope)) &&
    SHEETS_READ_SCOPES.some((scope) => scopes.includes(scope))
  )
}

/** True when a grant allows comment/suggestion writes for the requested Google resource kind. */
export function hasGoogleDocsWriteScope(scopes: readonly string[], kind: "doc" | "sheet"): boolean {
  return kind === "doc"
    ? scopes.includes("https://www.googleapis.com/auth/documents")
    : scopes.includes("https://www.googleapis.com/auth/spreadsheets")
}

export async function getGoogleDocsSettings(
  credentialContext?: PersonalCredentialContext
): Promise<GoogleDocsProviderSettings> {
  let preferences: GoogleDocsProviderSettings = {}
  try {
    preferences = (await getSettings()).docsProviders?.google ?? {}
  } catch {
    /* Read-only UI remains usable while the DB is unavailable. */
  }
  return connectionSettings(preferences, credentialContext)
}

async function connectionSettings(
  preferences: GoogleDocsProviderSettings,
  credentialContext?: PersonalCredentialContext
): Promise<GoogleDocsProviderSettings> {
  try {
    const { lineages } = await googleState({ action: "snapshot" }, credentialContext)
    const connection = lineages.find(
      (lineage) => lineage.status === "connected" && hasGoogleDocsReadScopes(lineage.scopes)
    )
    return {
      ...preferences,
      connected: Boolean(connection),
      accountEmail: connection?.email ?? undefined,
      grantedScopes: connection?.scopes.join(" "),
    }
  } catch {
    // Never trust a singleton's stale connected flag if the credential owner
    // cannot confirm it. Authoritative operations surface their actual error.
    return { clientId: preferences.clientId, connected: false }
  }
}

type GoogleSettingsListener = (settings: GoogleDocsProviderSettings) => void
const settingsListeners = new Map<GoogleSettingsListener, PersonalCredentialContext | undefined>()
let stopStateSubscription: (() => void) | undefined
let notificationVersion = 0
function notifySettings(settings: GoogleDocsProviderSettings) {
  for (const listener of settingsListeners.keys()) {
    try {
      listener(settings)
    } catch {
      /* A listener cannot undo a committed save. */
    }
  }
}
async function reloadConnection() {
  const version = ++notificationVersion
  for (const [listener, context] of settingsListeners) {
    const settings = await getGoogleDocsSettings(context)
    if (version === notificationVersion && settingsListeners.has(listener)) listener(settings)
  }
}

/** Observe committed connection state in the credential-owning host. */
export function subscribeGoogleDocsSettings(
  listener: GoogleSettingsListener,
  credentialContext?: PersonalCredentialContext
): () => void {
  settingsListeners.set(listener, credentialContext)
  if (!stopStateSubscription)
    stopStateSubscription = subscribeGoogleStateChanged(() => {
      void reloadConnection()
    })
  return () => {
    settingsListeners.delete(listener)
    if (!settingsListeners.size) {
      stopStateSubscription?.()
      stopStateSubscription = undefined
    }
  }
}

export async function updateGoogleDocsSettings(
  patch:
    | Partial<GoogleDocsProviderSettings>
    | ((current: GoogleDocsProviderSettings) => GoogleDocsProviderSettings),
  credentialContext?: PersonalCredentialContext
): Promise<GoogleDocsProviderSettings> {
  // Apply inside the database's existing save queue, never to a stale snapshot.
  const saved = await saveSettings((settings) => {
    const providers = settings.docsProviders ?? {}
    const current = providers.google ?? {}
    const next = typeof patch === "function" ? patch(current) : { ...current, ...patch }
    return { docsProviders: { ...providers, google: next } }
  })
  // The DB keeps preferences; host state supplies credential readiness.
  const next = await connectionSettings(saved.docsProviders?.google ?? {}, credentialContext)
  ++notificationVersion
  notifySettings(next)
  return next
}

/** Write-only: renderer code can observe presence, never retrieve the secret. */
export async function saveGoogleClientSecret(
  secret: string,
  configuredClientId?: string
): Promise<void> {
  const clientId = (configuredClientId ?? (await getGoogleDocsSettings()).clientId)?.trim()
  if (!clientId) throw new Error("Google OAuth client id is required")
  await googleState({ action: "setClientSecret", clientId, secret })
}

export async function clearGoogleClientSecret(clientId: string): Promise<void> {
  await googleState({ action: "clearClientSecret", clientId })
}
