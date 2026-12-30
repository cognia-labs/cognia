/**
 * What GitHub accounts are registered under, and where each of them lives.
 *
 * Their credentials belong to Host connections (ADR-0287), which hold and hand
 * them out. This module only still reads the ones an earlier version stored;
 * `github-account-upgrade.ts` moves those to a connection.
 */
import { createKeyringStore } from "@/lib/credentials/keyring-store"
import { GITHUB_CREDENTIAL_NAMESPACE } from "@/lib/credentials/github-credential-claims"
import { listAuthConnections, type AuthConnectionRow } from "@/lib/db/auth-connections"
import { getDb } from "@/lib/db/schema"
import { GITHUB_DOT_COM, parseGithubHost, type GithubHost } from "@/lib/github/host"
import { registerAuthenticationProvider } from "@/lib/plugin/auth/auth-provider-registry"
import { registerConnectionKeyExchange } from "@/lib/plugin/auth/connection-manager"
import {
  GITHUB_APP_PROVIDER_ID,
  GITHUB_OAUTH_PROVIDER_ID,
  GITHUB_PAT_PROVIDER_ID,
  isUnverifiedGithubAccount,
} from "./github-account"
import { refuseGithubAppKey, reportInstallation } from "./github-app"
import type { GithubAppDeps } from "./github-app-client"
import { githubAppExchange } from "./github-app-tokens"

const APP_PREFIX = "app:"
const PAT_PREFIX = "pat:"

export interface GithubIntegrationSecretStore {
  /** False while the store cannot tell what it holds, such as a locked browser vault. */
  isPersistent?(): boolean
  load(key: string): Promise<string | null>
  delete(key: string): Promise<void>
}

/** Absent before the integrations start and after they end. */
let secrets: GithubIntegrationSecretStore | undefined

/** What an earlier version stored under `name`; undefined when the store has nothing. */
async function loadStored<T>(name: string): Promise<T | undefined> {
  if (!secrets) throw new Error("GitHub sign-in is not ready")
  const raw = await secrets.load(name)
  if (raw) return JSON.parse(raw) as T
  if (secrets.isPersistent?.() === false) throw new Error("The secret store is locked")
  return undefined
}

/** The server as it was typed (ADR-0176). Only valid ones were ever stored; none is github.com. */
const hostOf = (stored: { hostUrl?: string }) => parseGithubHost(stored.hostUrl) ?? GITHUB_DOT_COM

/** A token an earlier version stored, waiting to be checked. */
export interface StoredGithubToken {
  token: string
  host: GithubHost
}

/**
 * The token of an account from an earlier version, or undefined when the
 * secret store has none. Throws when the store cannot be read, which is not
 * the same as an account without a token.
 */
export async function loadStoredGithubToken(
  sessionId: string
): Promise<StoredGithubToken | undefined> {
  const stored = await loadStored<{ token: string; hostUrl?: string }>(`${PAT_PREFIX}${sessionId}`)
  return stored && { token: stored.token, host: hostOf(stored) }
}

/** An App account an earlier version stored, waiting to be moved. */
export interface StoredGithubApp {
  appId: number
  installationId: string
  privateKey: string
  host: GithubHost
  /** The App's bot user, once it was looked up. */
  actor?: NonNullable<AuthConnectionRow["actor"]>
}

/** The same for an App account, and it throws for the same reason. */
export async function loadStoredGithubApp(sessionId: string): Promise<StoredGithubApp | undefined> {
  const stored = await loadStored<{
    appId: number
    installationId: number
    privateKey: string
    hostUrl?: string
    identity?: { login: string; id: number; resolvedAt: number }
  }>(`${APP_PREFIX}${sessionId}`)
  return (
    stored && {
      appId: stored.appId,
      installationId: String(stored.installationId),
      privateKey: stored.privateKey,
      host: hostOf(stored),
      ...(stored.identity ? { actor: { ...stored.identity, id: String(stored.identity.id) } } : {}),
    }
  )
}

/**
 * Which GitHub deployment a stored account talks to (ADR-0176). Undefined for
 * one whose credential cannot be read, so that a caller can tell that from
 * github.com and does not send a credential where it was not issued.
 */
export async function githubHostForSession(sessionId: string): Promise<GithubHost | undefined> {
  const connection = await getDb().authConnections.get(sessionId)
  if (connection) return parseGithubHost(connection.issuer)
  if (!secrets) return undefined
  // Nothing says which of the two wrote the session.
  for (const load of [loadStoredGithubApp, loadStoredGithubToken]) {
    const stored = await load(sessionId).catch(() => undefined)
    if (stored) return stored.host
  }
  return undefined
}

/**
 * Every deployment the user has an account on, github.com included.
 *
 * This is the allow-list `resolveGithubHostForRemote` matches a remote
 * against. A host nobody configured is not on it, which is what keeps
 * "recognise the remote" from becoming "reach any host".
 */
export async function configuredGithubHosts(): Promise<GithubHost[]> {
  const connections = await Promise.all(
    [GITHUB_PAT_PROVIDER_ID, GITHUB_APP_PROVIDER_ID].map((id) => listAuthConnections(id))
  )
  const earlier = await getDb().integrationAccounts.filter(isUnverifiedGithubAccount).toArray()
  const hosts = [
    ...connections.flat().map(({ issuer }) => parseGithubHost(issuer)),
    ...(await Promise.all(earlier.map((account) => githubHostForSession(account.authSessionId)))),
  ]
  // Two accounts on one server are one host.
  const byId = new Map([[GITHUB_DOT_COM.id, GITHUB_DOT_COM]])
  for (const host of hosts) if (host) byId.set(host.id, host)
  return [...byId.values()]
}

export interface GithubIntegrationAuthDependencies extends GithubAppDeps {
  store?: GithubIntegrationSecretStore
}

/**
 * Accounts are connected on the Integrations page, so no provider signs in by
 * itself. Each still deletes what an earlier version stored for its accounts.
 */
const hostProvider = (
  id: string,
  label: string,
  removeSession: (sessionId: string) => Promise<void> = async () => undefined
) =>
  registerAuthenticationProvider({
    id,
    label,
    pluginId: null,
    management: "host",
    getSessions: async () => [],
    async createSession() {
      throw new Error("GitHub accounts are connected on the Integrations page")
    },
    removeSession,
  })

export function registerGithubIntegrationAuthProviders({
  store = createKeyringStore(GITHUB_CREDENTIAL_NAMESPACE),
  ...deps
}: GithubIntegrationAuthDependencies = {}): () => void {
  secrets = store
  const disposers = [
    hostProvider(GITHUB_APP_PROVIDER_ID, "GitHub App", (id) => store.delete(`${APP_PREFIX}${id}`)),
    hostProvider(GITHUB_PAT_PROVIDER_ID, "GitHub", (id) => store.delete(`${PAT_PREFIX}${id}`)),
    hostProvider(GITHUB_OAUTH_PROVIDER_ID, "GitHub (Cognia sign-in)"),
    registerConnectionKeyExchange(
      GITHUB_APP_PROVIDER_ID,
      githubAppExchange({
        ...deps,
        onKeyRefused: refuseGithubAppKey,
        onInstallation: reportInstallation,
      })
    ),
  ]
  return () => {
    if (secrets === store) secrets = undefined
    for (const dispose of disposers) dispose()
  }
}
