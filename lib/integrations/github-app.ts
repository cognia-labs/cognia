/**
 * GitHub App accounts as Host connections (ADR-0287).
 *
 * The account is one installation of an App. Its credential is the App's
 * private key, which every installation of that App here shares: a key GitHub
 * refuses for one is refused for all, and a new one serves all.
 */
import type { AuthConnectionRef } from "@cognia/plugin-contract/types/plugin/plugin-auth"
import {
  getAuthConnection,
  listAuthConnections,
  type AuthConnectionRow,
} from "@/lib/db/auth-connections"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  createIntegrationAccount,
  getIntegrationAccount,
  updateIntegrationAccount,
} from "@/lib/db/integrations"
import { GithubPausedError } from "@/lib/github/rate-limit"
import { getProvider } from "@/lib/plugin/auth/auth-provider-registry"
import { ConnectionKeyUnavailable } from "@/lib/plugin/auth/connection-keys"
import { getConnectionManager, type ConnectionKeyUse } from "@/lib/plugin/auth/connection-manager"
import { GithubAccessUnavailable, startGithubAccess } from "./github-access"
import { GITHUB_APP_PROVIDER_ID, githubAppClientId, githubAppIdOf } from "./github-account"
import {
  askGithubAsApp,
  githubAppFailure,
  GithubAppError,
  readGithubInstallation,
  type GithubApp,
  type GithubAppAnswer,
  type GithubAppDeps,
  type GithubInstallation,
} from "./github-app-client"
import { GithubAppKeyMalformed, normalizeGithubAppKey } from "./github-app-key"
import { githubPermissionList } from "./github-app-permissions"
import { forgetGithubInstallation } from "./github-app-tokens"
import {
  announceGithubToken,
  followGithubConnection,
  githubAccountsOfConnection,
  githubHostOfConnection,
  recordGithubToken,
  refuseGithubToken,
  resumeGithubWork,
} from "./github-connection"
import {
  reportGithubInstallation,
  unavailableGithubInstallation,
} from "./github-installation-store"
import { workingInstallationStatus } from "./github-lifecycle"
import { createGithubAccountFetch } from "./github-request"
import { getRegisteredIntegration } from "./registry"

const ACTOR_FRESH_MS = 24 * 60 * 60_000

/** Every installation of the same App connected here, `row` included. */
async function installationsOfSameApp(row: AuthConnectionRow): Promise<AuthConnectionRow[]> {
  return (await listGithubAppConnections()).filter(
    (other) => other.issuer === row.issuer && other.clientId === row.clientId
  )
}

/** The installations connected here, those with a refused key included. */
export async function listGithubAppConnections(): Promise<AuthConnectionRow[]> {
  const rows = await listAuthConnections(GITHUB_APP_PROVIDER_ID)
  return rows.filter((row) => row.status !== "revoked" && row.status !== "tombstoned")
}

async function requireConnection(ref: string): Promise<AuthConnectionRow> {
  const row = await getAuthConnection(ref)
  if (row?.providerId !== GITHUB_APP_PROVIDER_ID || !row.keys)
    throw new Error("The GitHub App account is no longer connected")
  return row
}

/** Puts the App's key on the connection of its installation. Asks GitHub nothing. */
export async function storeGithubAppKey(
  { appId, host, privateKey }: GithubApp,
  installation: Pick<GithubInstallation, "id" | "owner">
): Promise<{ ref: AuthConnectionRef; keyId: string; created: boolean }> {
  const provider = getProvider(GITHUB_APP_PROVIDER_ID)
  if (!provider) throw new Error("GitHub sign-in is not ready")
  return getConnectionManager().connectKey(
    provider,
    {
      issuer: host.webBaseUrl,
      clientId: githubAppClientId(appId),
      // Not a "bot": those may write on a standing grant, without a person.
      principal: { id: installation.id, kind: "service" },
      accountLabel: installation.owner,
      scopes: [],
    },
    { reach: { kind: "all" }, secret: privateKey, format: "app-key" },
    { authMethod: "client-credentials" }
  )
}

/** Has GitHub confirm the key by asking for the installation with it. Stores nothing. */
export async function verifyGithubApp(
  app: GithubApp,
  installationId: string,
  deps: GithubAppDeps = {}
): Promise<{ app: GithubApp; found: GithubInstallation }> {
  const privateKey = await normalizeGithubAppKey(app.privateKey).catch((error: unknown) => {
    throw error instanceof GithubAppKeyMalformed ? new GithubAppError("malformed") : error
  })
  const verified = { ...app, privateKey }
  return { app: verified, found: await readGithubInstallation(verified, installationId, deps) }
}

/** A key GitHub just confirmed works for all of the App's installations here, and work goes on. */
export async function announceGithubAppKey(
  ref: string,
  keyId: string,
  app: GithubApp,
  found: GithubInstallation,
  event: "added" | "renewed",
  now: number
): Promise<void> {
  for (const other of await installationsOfSameApp(await requireConnection(ref))) {
    if (other.id === ref) continue
    const refused = !other.keys?.some((key) => key.status === "valid")
    const { ref: stored, created } = await storeGithubAppKey(app, {
      id: other.principalId,
      owner: other.accountLabel,
    })
    // A person removed that account meanwhile.
    if (created) await getConnectionManager().disconnect(stored)
    if (created || !refused) continue
    await followGithubConnection(other.id, now)
    await resumeGithubWork(other.id)
  }
  forgetGithubInstallation(ref)
  await reportInstallation(ref, found, now)
  await announceGithubToken(ref, keyId, event, now)
}

export interface ConnectGithubAppInput extends GithubApp {
  pluginId: string
  integrationId: string
  installationId: string
  /** The person says that the App serves Cognia only, so its webhook may be changed. */
  dedicatedAppConfirmed?: boolean
}

/** Checks the App's key and connects one installation. When it cannot be, nothing is left behind. */
export async function connectGithubApp(
  {
    pluginId,
    integrationId,
    installationId,
    dedicatedAppConfirmed,
    ...given
  }: ConnectGithubAppInput,
  deps: GithubAppDeps = {}
): Promise<{ account: IntegrationAccountRow; outcome: "connected" | "keyReplaced" }> {
  if (!getRegisteredIntegration(pluginId, integrationId)) throw new GithubAccessUnavailable()
  const { app, found } = await verifyGithubApp(given, installationId, deps)
  const { ref, keyId, created } = await storeGithubAppKey(app, found)
  let known: boolean
  let account: IntegrationAccountRow
  try {
    known = (await githubAccountsOfConnection(ref)).some((row) => row.pluginId === pluginId)
    account = await createIntegrationAccount(pluginId, {
      integrationId,
      providerId: GITHUB_APP_PROVIDER_ID,
      authSessionId: ref,
      connectionId: ref,
      remoteAccountId: found.id,
      label: found.owner,
      dedicatedAppConfirmed,
    })
  } catch (error) {
    if (created) await getConnectionManager().disconnect(ref)
    throw error
  }
  // Reading comes with the connection. An account that is here already keeps
  // what a person decided, including to take it all away.
  if (!known) await startGithubAccess(account, "read")
  else if (dedicatedAppConfirmed)
    await updateIntegrationAccount(pluginId, account.id, { dedicatedAppConfirmed })
  await announceGithubAppKey(ref, keyId, app, found, known ? "renewed" : "added", nowOf(deps))
  return {
    account: (await getIntegrationAccount(pluginId, account.id)) ?? account,
    outcome: known ? "keyReplaced" : "connected",
  }
}

/** A new key for an App that is connected already. */
export async function renewGithubAppKey(
  ref: string,
  privateKey: string,
  deps: GithubAppDeps = {}
): Promise<void> {
  const row = await requireConnection(ref)
  assertNotPaused(row, nowOf(deps))
  const { app, found } = await keepingWait(row.id, () =>
    verifyGithubApp(appOf(row, privateKey), row.principalId, deps)
  )
  const { keyId } = await storeGithubAppKey(app, found)
  await announceGithubAppKey(ref, keyId, app, found, "renewed", nowOf(deps))
}

/** GitHub does not accept the App's key any more: 401 to a request signed with it. */
export async function refuseGithubAppKey(
  ref: string,
  refused: ConnectionKeyUse & { secret: string }
): Promise<void> {
  const row = await getAuthConnection(ref)
  if (!row) return
  await refuseGithubToken(ref, refused)
  for (const other of await installationsOfSameApp(row))
    for (const key of other.keys ?? []) {
      if (other.id === ref || key.status !== "valid") continue
      const same = await getConnectionManager().openConnectionKey(other.id, key.id)
      if (same.secret === refused.secret) await refuseGithubToken(other.id, same)
    }
}

const nowOf = (deps: GithubAppDeps) => (deps.now ?? Date.now)()

function assertNotPaused(row: AuthConnectionRow, now: number): void {
  if ((row.pausedUntil ?? 0) > now) throw new GithubAppError("paused", { until: row.pausedUntil })
}

/** GitHub's requests to wait are for everything that goes through the connection. */
async function keepingWait<T>(ref: AuthConnectionRef, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof GithubAppError && error.until !== undefined)
      await getConnectionManager().pauseConnection(ref, error.until)
    throw error
  }
}

const appOf = (row: AuthConnectionRow, privateKey: string): GithubApp => ({
  appId: githubAppIdOf(row),
  host: githubHostOfConnection(row),
  privateKey,
})

/** A request about the App itself, such as its webhook. */
export async function authenticatedGithubAppRequest<T>(
  ref: string,
  path: string,
  init?: { method?: string; body?: Record<string, unknown> },
  deps: GithubAppDeps = {}
): Promise<GithubAppAnswer<T>> {
  if (!/^\/app(?:\/|$)/.test(path)) throw new Error("GitHub App requests are limited to /app APIs")
  const row = await requireConnection(ref)
  const now = nowOf(deps)
  if ((row.pausedUntil ?? 0) > now) throw new GithubPausedError(row.pausedUntil!, now)
  const valid = row.keys!.find((key) => key.status === "valid")
  if (!valid)
    throw new ConnectionKeyUnavailable("key-rejected", { access: "write" }, row.keys![0]?.id)
  const key = await getConnectionManager().openConnectionKey(row.id, valid.id)
  const answer = await askGithubAsApp<T>(appOf(row, key.secret), path, init, deps)
  if (answer.status < 400) return answer
  const { problem, until } = githubAppFailure(answer, nowOf(deps))
  if (problem === "refused") await refuseGithubAppKey(ref, key)
  if (until !== undefined) await getConnectionManager().pauseConnection(row.id, until)
  return answer
}

/** Which GitHub App an account is an installation of. Undefined for any other account. */
export async function githubAppKey(ref: string): Promise<string | undefined> {
  const row = await getAuthConnection(ref)
  return row?.providerId === GITHUB_APP_PROVIDER_ID
    ? `${githubHostOfConnection(row).id}/${githubAppIdOf(row)}`
    : undefined
}

/** What the integration's manifest asks an App to be allowed, as `name:level`. */
const requiredPermissions = (account: IntegrationAccountRow) => [
  ...(getRegisteredIntegration(
    account.pluginId,
    account.integrationId
  )?.definition.authStrategies.find(({ providerId }) => providerId === GITHUB_APP_PROVIDER_ID)
    ?.scopes ??
    account.status?.requiredPermissions ??
    []),
]

/**
 * Writes GitHub's word on the installation to every account that stands for it,
 * and whose it is to the connection: owners are renamed, and an account from an
 * earlier version says only what somebody typed.
 */
export async function reportInstallation(
  ref: string,
  found: GithubInstallation | "revoked" | "suspended",
  now = Date.now()
): Promise<void> {
  const checkedAt = new Date(now).toISOString()
  const state = typeof found === "string" ? found : found.suspended ? "suspended" : undefined
  if (typeof found !== "string" && found.owner !== (await getAuthConnection(ref))?.accountLabel)
    await getConnectionManager().describeConnection(ref as AuthConnectionRef, {
      accountLabel: found.owner,
    })
  const asOf = {
    ...(typeof found !== "string" && found.updatedAt !== undefined
      ? { updatedAt: found.updatedAt }
      : {}),
    receivedAt: checkedAt,
  }
  for (const { id } of await githubAccountsOfConnection(ref))
    await reportGithubInstallation(id, asOf, (account) => {
      const status = {
        health: account.health,
        checkedAt,
        ...account.status,
        ...(typeof found === "string"
          ? {}
          : {
              requiredPermissions: requiredPermissions(account).sort(),
              grantedPermissions: githubPermissionList(found.permissions),
            }),
      }
      return state
        ? unavailableGithubInstallation({ ...account, status }, state, checkedAt)
        : { status: workingInstallationStatus({ ...account, status }, checkedAt) }
    })
}

/** Asks GitHub about the installation, with one of the account's keys. */
export async function recheckGithubAppKey(
  ref: string,
  keyId: string,
  deps: GithubAppDeps = {}
): Promise<"valid" | "refused"> {
  const manager = getConnectionManager()
  const row = await requireConnection(ref)
  assertNotPaused(row, nowOf(deps))
  const key = await manager.openConnectionKey(row.id, keyId)
  let found: GithubInstallation | "revoked"
  try {
    found = await keepingWait(row.id, () =>
      readGithubInstallation(appOf(row, key.secret), row.principalId, deps)
    )
  } catch (error) {
    if (!(error instanceof GithubAppError)) throw error
    if (error.problem === "refused" || error.problem === "malformed") {
      await refuseGithubAppKey(ref, key)
      return "refused"
    }
    if (error.problem !== "not-installed") throw error
    // GitHub knew the App by its key, and says the installation is gone.
    found = "revoked"
  }
  const refusedBefore = row.keys!.find((known) => known.id === keyId)?.status === "rejected"
  await manager.confirmConnectionKey(row.id, key, {
    accountLabel: found === "revoked" ? row.accountLabel : found.owner,
  })
  forgetGithubInstallation(ref)
  await reportInstallation(ref, found, nowOf(deps))
  if (refusedBefore) {
    await resumeGithubWork(ref)
    await recordGithubToken(ref, "restored")
  }
  return "valid"
}

/**
 * Who an App account posts as: GitHub writes an installation's comments as the
 * App's bot user, `<slug>[bot]`, whose numeric id is what a Bot compares an
 * event's sender against to recognise its own output.
 */
export interface GithubAppIdentity {
  login: string
  id: number
}

/**
 * The bot user an App account writes as. Only the App itself can learn its
 * slug, so the Host asks once, keeps the answer with the connection and asks
 * again each day, which is how a renamed App is noticed.
 */
export async function githubAppIdentity(
  ref: string,
  deps: GithubAppDeps = {}
): Promise<GithubAppIdentity> {
  const row = await requireConnection(ref)
  const known = row.actor && { login: row.actor.login, id: Number(row.actor.id) }
  if (known && nowOf(deps) - row.actor!.resolvedAt < ACTOR_FRESH_MS) return known
  try {
    const app = await authenticatedGithubAppRequest<{ slug?: unknown }>(ref, "/app", {}, deps)
    const slug = app.status === 200 ? app.data?.slug : undefined
    if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/i.test(slug))
      throw new Error(`GitHub App identity lookup failed with status ${app.status}`)
    const login = `${slug}[bot]`
    // A public profile, but some Enterprise servers show nothing without a token.
    const host = githubHostOfConnection(row)
    const ask = createGithubAccountFetch(
      { id: ref, connectionId: ref },
      {},
      { host, fetch: deps.fetch }
    )
    const response = await ask(`${host.apiBaseUrl}/users/${encodeURIComponent(login)}`, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    })
    const user = response.ok ? ((await response.json()) as { id?: unknown }) : {}
    if (typeof user.id !== "number" || !Number.isSafeInteger(user.id) || user.id < 1)
      throw new Error(`GitHub App bot user lookup failed with status ${response.status}`)
    await getConnectionManager().describeConnection(row.id, {
      actor: { login, id: String(user.id), resolvedAt: nowOf(deps) },
    })
    return { login, id: user.id }
  } catch (error) {
    // Yesterday's answer is right unless the App was renamed since; an outage
    // must not make a Bot stop recognising its own comments.
    if (known) return known
    throw error
  }
}
