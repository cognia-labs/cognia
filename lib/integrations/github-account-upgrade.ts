/**
 * Accounts from before ADR-0287 kept a token GitHub was never asked about,
 * under a name somebody typed. Each is checked once, one after the other, and
 * joins the connection of the person GitHub names. The account itself stays:
 * its subscriptions, webhooks, Bots and waiting work go on, and it may still
 * do what it could do.
 *
 * An App account always said which installation it is, so it moves to its
 * connection without a question to GitHub.
 *
 * GitHub counts refused sign-ins against the address they come from. So a
 * refused token is not sent a second time, whatever happens afterwards; only a
 * person can ask for that.
 */
import { loggers } from "@cognia/logging"
import type { AuthConnectionRef } from "@cognia/plugin-contract/types/plugin/plugin-auth"
import {
  getAuthConnection,
  listAuthConnections,
  type AuthKeyReach,
} from "@/lib/db/auth-connections"
import {
  bindIntegrationAccountConnection,
  listIntegrationAccounts,
  updateIntegrationAccount,
} from "@/lib/db/integrations"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { GITHUB_DOT_COM, type GithubHost } from "@/lib/github/host"
import { getProvider } from "@/lib/plugin/auth/auth-provider-registry"
import { withAuthLock } from "@/lib/plugin/auth/connection-credentials"
import { getConnectionManager } from "@/lib/plugin/auth/connection-manager"
import { refreshGithubAccess } from "./github-access"
import {
  GITHUB_APP_PROVIDER_ID,
  GITHUB_CHECK_PAUSED,
  GITHUB_PAT_PROVIDER_ID,
  GITHUB_TOKEN_REFUSED,
  githubAppClientId,
  githubCheckPausedUntil,
  isUnverifiedGithubAccount,
} from "./github-account"
import {
  announceGithubAppKey,
  listGithubAppConnections,
  recheckGithubAppKey,
  storeGithubAppKey,
  verifyGithubApp,
} from "./github-app"
import type { GithubApp, GithubAppDeps } from "./github-app-client"
import { GithubAppKeyMalformed, normalizeGithubAppKey } from "./github-app-key"
import {
  loadStoredGithubApp,
  loadStoredGithubToken,
  type StoredGithubApp,
  type StoredGithubToken,
} from "./github-auth"
import {
  announceGithubToken,
  githubAccountsOfConnection,
  GithubTokenError,
  recordGithubToken,
  resumeGithubWork,
  storeGithubToken,
  verifyGithubToken,
  type GithubConnectionDeps,
  type GithubTokenProblem,
  type VerifiedGithubToken,
} from "./github-connection"
import { getRegisteredIntegration } from "./registry"

const log = loggers.store
const LOCK = "cognia-github-account-upgrade"
const REMOVED = "The GitHub account was removed while GitHub was asked"

/** Sessions GitHub answered in this app run without saying who the token belongs to. */
const unclear = new Set<string>()

export function __resetGithubAccountUpgradeForTesting(): void {
  unclear.clear()
}

type GithubProviderId = typeof GITHUB_PAT_PROVIDER_ID | typeof GITHUB_APP_PROVIDER_ID

/** Accounts nobody checked yet, by the session their credential is stored under, oldest first. */
async function unverifiedSessions(
  providerId: GithubProviderId = GITHUB_PAT_PROVIDER_ID
): Promise<Map<string, IntegrationAccountRow[]>> {
  const rows = await getDb()
    .integrationAccounts.where("providerId")
    .equals(providerId)
    .filter(isUnverifiedGithubAccount)
    .sortBy("createdAt")
  const sessions = new Map<string, IntegrationAccountRow[]>()
  for (const row of rows)
    sessions.set(row.authSessionId, [...(sessions.get(row.authSessionId) ?? []), row])
  return sessions
}

const integrationRuns = (account: IntegrationAccountRow) =>
  !!getRegisteredIntegration(account.pluginId, account.integrationId)

/** Refused before, now or by the version that stored it; asking again needs a person. */
const wasRefused = (account: IntegrationAccountRow) => account.health === "revoked"
/** An App account whose own key was looked for and is no use. */
const lacksKey = (account: IntegrationAccountRow) => account.status?.code === GITHUB_TOKEN_REFUSED

async function markProblem(
  accounts: readonly IntegrationAccountRow[],
  problem: Exclude<GithubTokenProblem, "paused" | "offline"> | "missing",
  now: number
): Promise<void> {
  const refused = problem === "refused" || problem === "malformed" || problem === "missing"
  const health = refused ? ("revoked" as const) : ("unknown" as const)
  for (const { pluginId, id } of accounts)
    await updateIntegrationAccount(pluginId, id, {
      health,
      status: {
        health,
        checkedAt: new Date(now).toISOString(),
        code: refused ? GITHUB_TOKEN_REFUSED : `github-${problem}`,
        ...(refused ? { recoveryAction: "reconnect" as const } : {}),
      },
    })
}

/** GitHub asked to wait. Kept with the accounts, so every window and the next start know. */
async function markPaused(
  accounts: readonly IntegrationAccountRow[],
  until: number,
  now: number
): Promise<void> {
  for (const { pluginId, id } of accounts)
    await updateIntegrationAccount(pluginId, id, {
      health: "unknown",
      status: {
        health: "unknown",
        checkedAt: new Date(now).toISOString(),
        code: GITHUB_CHECK_PAUSED,
        rateLimit: { retryAt: new Date(until).toISOString() },
      },
    })
}

const pausedUntil = (sessions: Map<string, IntegrationAccountRow[]>) =>
  Math.max(0, ...[...sessions.values()].flat().map(githubCheckPausedUntil))

/** A backup that was written through this account goes on through its connection. */
async function moveBackupCredential(
  providerId: GithubProviderId,
  sessionId: string,
  ref: string
): Promise<void> {
  const { getBackupDestinationsSettings, updateBackupDestinationsSettings } =
    await import("@/lib/data/destinations/config")
  const uses = (credential: unknown) => {
    const used = credential as { kind?: string; providerId?: string; sessionId?: string }
    return (
      used?.kind === "auth-session" &&
      used.providerId === providerId &&
      used.sessionId === sessionId
    )
  }
  if (!uses((await getBackupDestinationsSettings()).github?.credential)) return
  await updateBackupDestinationsSettings((current) =>
    uses(current.github?.credential)
      ? {
          ...current,
          github: {
            ...current.github!,
            credential: { kind: "auth-session", providerId, sessionId: ref },
          },
        }
      : current
  )
}

interface Adoption {
  providerId: GithubProviderId
  sessionId: string
  /** What GitHub calls the account, where that was only typed before. */
  identity: Partial<Pick<IntegrationAccountRow, "remoteAccountId" | "label">>
  /** Puts the credential on its connection. */
  store: () => Promise<{ ref: AuthConnectionRef; keyId: string; created: boolean }>
  /** The accounts have moved; the rest of the app does not know it yet. */
  announce: (ref: string, keyId: string) => Promise<void>
}

/**
 * Moves the accounts of one session to their connection. Each step can
 * run again until the accounts themselves have moved, which is why they go
 * after everything that would otherwise be left halfway. The old credential
 * goes last. Undefined when a person removed the accounts while GitHub was
 * asked: then their credential is not kept either.
 */
async function adopt({
  providerId,
  sessionId,
  identity,
  store,
  announce,
}: Adoption): Promise<{ ref: string; keyId: string } | undefined> {
  const accounts = (await unverifiedSessions(providerId)).get(sessionId)
  if (!accounts) return undefined
  const known = new Set(
    (await listAuthConnections(providerId)).flatMap(({ keys = [] }) => keys.map(({ id }) => id))
  )
  const stored = await store()
  const { ref } = stored
  await moveBackupCredential(providerId, sessionId, ref)
  const connectionRevision = (await getAuthConnection(ref))!.revision
  const moved: IntegrationAccountRow[] = []
  for (const { pluginId, id } of accounts)
    try {
      moved.push(
        await bindIntegrationAccountConnection(pluginId, id, ref, {
          authSessionId: ref,
          // The Host's own provider; rows from before it was recorded say nothing.
          providerOwnerPluginId: null,
          ...identity,
          connectionKeyId: stored.keyId,
          accessWhenReady: "full",
          connectionRevision,
        })
      )
    } catch (error) {
      if (await getDb().integrationAccounts.get(id)) throw error
    }
  if (!moved.length) {
    await moveBackupCredential(providerId, ref, sessionId)
    if (stored.created) await getConnectionManager().disconnect(stored.ref)
    else if (!known.has(stored.keyId))
      await getConnectionManager().removeConnectionKey(stored.ref, stored.keyId)
    return undefined
  }
  await refreshGithubAccess(moved)
  await announce(ref, stored.keyId)
  await getProvider(providerId)?.removeSession?.(sessionId)
  return { ref, keyId: stored.keyId }
}

const adoptToken = (
  sessionId: string,
  { token, host }: StoredGithubToken,
  found: VerifiedGithubToken,
  reach: AuthKeyReach,
  now: number
) =>
  adopt({
    providerId: GITHUB_PAT_PROVIDER_ID,
    sessionId,
    identity: { remoteAccountId: found.userId, label: found.login },
    store: () =>
      storeGithubToken(token, found, host, {
        // A classic token reaches everything. Whose repositories a fine-grained one
        // covers cannot be asked, so it stays open until a person says.
        reach: found.format === "classic" ? { kind: "all" } : reach,
        onSameReach: "keep",
      }),
    announce: (ref, keyId) => announceGithubToken(ref, keyId, "added", now),
  })

/** Undefined when its key is gone or is none; the account then waits for a person. */
async function moveGithubApp(
  sessionId: string,
  accounts: readonly IntegrationAccountRow[],
  now: number
): Promise<{ ref: string; keyId: string } | undefined> {
  const stored = await loadStoredGithubApp(sessionId)
  let app: StoredGithubApp | undefined
  try {
    app = stored && { ...stored, privateKey: await normalizeGithubAppKey(stored.privateKey) }
  } catch (error) {
    if (!(error instanceof GithubAppKeyMalformed)) throw error
  }
  if (!app) {
    await markProblem(accounts, stored ? "malformed" : "missing", now)
    return undefined
  }
  const { installationId: id, host, actor } = app
  // Only what somebody typed; GitHub's first answer about the installation corrects it.
  const owner = accounts[0].label
  return adopt({
    providerId: GITHUB_APP_PROVIDER_ID,
    sessionId,
    identity: {},
    async store() {
      const here = (await listGithubAppConnections()).find(
        (row) =>
          row.principalId === id &&
          row.issuer === host.webBaseUrl &&
          row.clientId === githubAppClientId(app.appId)
      )
      const known = here?.keys?.[0]
      // A key somebody gave it since is newer than this one. This very key
      // brings no news either: one that GitHub refused stays refused.
      const stays =
        known &&
        (known.status === "valid" ||
          (await getConnectionManager().openConnectionKey(here.id, known.id)).secret ===
            app.privateKey)
      const { ref, keyId, created } = stays
        ? { ref: here.id, keyId: known.id, created: false }
        : await storeGithubAppKey(app, { id, owner })
      if (actor) await getConnectionManager().describeConnection(ref, { actor })
      return { ref, keyId, created }
    },
    async announce(ref) {
      // GitHub was not asked, so what an earlier check said about the key is open again.
      for (const { pluginId, id, health, installation } of await githubAccountsOfConnection(ref))
        if (health === "revoked" && !installation)
          await updateIntegrationAccount(pluginId, id, { health: "unknown", status: undefined })
      await resumeGithubWork(ref)
      await recordGithubToken(ref, "added")
    },
  })
}

/** What one round has learned, so that it asks nothing twice. */
interface Round {
  /** Two accounts may hold the same token; GitHub counts every refusal. */
  asked: Map<string, Promise<VerifiedGithubToken>>
  /** Deployments that are out of reach or asked to be left alone, by id. */
  resting: Set<string>
}

async function upgradeSession(
  sessionId: string,
  accounts: readonly IntegrationAccountRow[],
  round: Round,
  deps: GithubConnectionDeps,
  now: () => number
): Promise<void> {
  let stored: StoredGithubToken | undefined
  try {
    stored = await loadStoredGithubToken(sessionId)
  } catch {
    // The secret store cannot be read now. That says nothing about the token.
    return
  }
  if (!stored) return markProblem(accounts, "missing", now())
  const { token, host } = stored
  if (round.resting.has(host.id)) return
  const question = `${host.id} ${token}`
  const answer = round.asked.get(question) ?? verifyGithubToken(token, host, deps)
  round.asked.set(question, answer)
  let found: VerifiedGithubToken
  try {
    found = await answer
  } catch (error) {
    if (!(error instanceof GithubTokenError)) throw error
    if (error.problem === "paused" || error.problem === "offline") round.resting.add(host.id)
    if (error.problem === "paused") await markPaused(accounts, error.detail.until!, now())
    // GitHub has not seen this token, so the next round may send it.
    else if (error.problem !== "offline") {
      unclear.add(sessionId)
      await markProblem(accounts, error.problem, now())
    }
    return
  }
  await adoptToken(sessionId, stored, found, { kind: "unknown" }, now())
}

export interface GithubAccountUpgradeOptions {
  /**
   * Leave accounts for later whose plugin does not run. While the app starts
   * it soon will, and what other plugins may do with the account then goes on
   * too; a plugin that is switched off must not hold the check up for ever.
   */
  waitForPlugins?: boolean
}

/** Checks the accounts that still need it. Safe to call often and from every window. */
export async function upgradeGithubAccounts(
  options: GithubAccountUpgradeOptions = {},
  deps: GithubConnectionDeps = {}
): Promise<void> {
  const now = deps.now ?? Date.now
  const ready = ([, accounts]: [string, IntegrationAccountRow[]]) =>
    !options.waitForPlugins || accounts.every(integrationRuns)
  const due = async () => {
    const sessions = await unverifiedSessions()
    if (pausedUntil(sessions) > now()) return []
    return [...sessions].filter(
      (session) => !unclear.has(session[0]) && !session[1].some(wasRefused) && ready(session)
    )
  }
  const dueApps = async () =>
    [...(await unverifiedSessions(GITHUB_APP_PROVIDER_ID))].filter(
      (session) => !session[1].some(lacksKey) && ready(session)
    )
  if (!getProvider(GITHUB_PAT_PROVIDER_ID)) return
  if (!(await due()).length && !(await dueApps()).length) return
  await withAuthLock(
    LOCK,
    async () => {
      for (const [sessionId, accounts] of await dueApps())
        // The secret store may not be readable now. That says nothing about the key.
        await moveGithubApp(sessionId, accounts, now()).catch((error) =>
          log.warn("moving an earlier GitHub App account failed", { error: String(error) })
        )
      const round: Round = { asked: new Map(), resting: new Set() }
      // Another window may have checked them while this one waited.
      for (const [sessionId, accounts] of await due())
        await upgradeSession(sessionId, accounts, round, deps, now)
    },
    "github-account-upgrade"
  )
}

/**
 * A plugin's integrations have just started. What its accounts may do is
 * written for the operations it has now, and accounts that waited for it can
 * be checked. The check asks GitHub, so nobody waits for it.
 */
export async function onIntegrationPluginReady(pluginId: string): Promise<void> {
  try {
    await refreshGithubAccess(await listIntegrationAccounts(pluginId))
  } catch (error) {
    log.warn("refreshing GitHub access failed", { pluginId, error: String(error) })
  }
  void upgradeGithubAccounts({ waitForPlugins: true }).catch((error) =>
    log.warn("checking earlier GitHub accounts failed", { error: String(error) })
  )
}

async function accountsBeside(
  integrationAccountId: string,
  providerId: GithubProviderId = GITHUB_PAT_PROVIDER_ID
): Promise<[string, IntegrationAccountRow[]]> {
  for (const [sessionId, accounts] of await unverifiedSessions(providerId))
    if (accounts.some((account) => account.id === integrationAccountId))
      return [sessionId, accounts]
  throw new Error("The GitHub account is no longer waiting for a check")
}

/** A person wants the token of an earlier version checked again. */
export async function recheckUnverifiedGithubAccount(
  integrationAccountId: string,
  deps: GithubConnectionDeps = {}
): Promise<"valid" | "refused"> {
  const now = deps.now ?? Date.now
  return withAuthLock(
    LOCK,
    async () => {
      const [sessionId, accounts] = await accountsBeside(integrationAccountId)
      const stored = await loadStoredGithubToken(sessionId)
      if (!stored) {
        await markProblem(accounts, "missing", now())
        return "refused"
      }
      const until = pausedUntil(await unverifiedSessions())
      if (until > now()) throw new GithubTokenError("paused", { until })
      let found: VerifiedGithubToken
      try {
        found = await verifyGithubToken(stored.token, stored.host, deps)
      } catch (error) {
        if (!(error instanceof GithubTokenError)) throw error
        if (error.problem === "paused") await markPaused(accounts, error.detail.until!, now())
        if (error.problem !== "refused" && error.problem !== "malformed") throw error
        await markProblem(accounts, error.problem, now())
        return "refused"
      }
      if (!(await adoptToken(sessionId, stored, found, { kind: "unknown" }, now())))
        throw new Error(REMOVED)
      return "valid"
    },
    "github-account-upgrade"
  )
}

export interface SignInToGithubAccountInput {
  integrationAccountId: string
  token: string
  /** Whose repositories a fine-grained token covers. */
  reach?: AuthKeyReach
  /** For an account whose old token is gone, and with it where it belongs. */
  host?: GithubHost
  /** The person has seen that this login is not the name the account had. */
  acceptLogin?: string
}

/**
 * A new token for an account from an earlier version. Its name was typed, so
 * it says little about who it was: a different login needs a person's word
 * before the account's subscriptions and Bots go on as that login.
 */
export async function signInToGithubAccount(
  input: SignInToGithubAccountInput,
  deps: GithubConnectionDeps = {}
): Promise<{ ref: string; keyId: string; login: string }> {
  const now = deps.now ?? Date.now
  return withAuthLock(
    LOCK,
    async () => {
      const [sessionId, accounts] = await accountsBeside(input.integrationAccountId)
      const stored = await loadStoredGithubToken(sessionId).catch(() => undefined)
      const host = stored?.host ?? input.host ?? GITHUB_DOT_COM
      const token = input.token.trim()
      const found = await verifyGithubToken(token, host, deps)
      const same = (name: string | undefined) => name?.toLowerCase() === found.login.toLowerCase()
      if (!accounts.every(({ label }) => same(label.trim())) && !same(input.acceptLogin))
        throw new GithubTokenError("other-person", { login: found.login })
      const reach = input.reach ?? { kind: "self" as const }
      const adopted = await adoptToken(sessionId, { token, host }, found, reach, now())
      if (!adopted) throw new Error(REMOVED)
      return { ...adopted, login: found.login }
    },
    "github-account-upgrade"
  )
}

/** A person wants an App account of an earlier version checked: it moves, then GitHub is asked. */
export async function recheckUnverifiedGithubApp(
  integrationAccountId: string,
  deps: GithubAppDeps = {}
): Promise<"valid" | "refused"> {
  const moved = await withAuthLock(
    LOCK,
    async () => {
      const [sessionId, accounts] = await accountsBeside(
        integrationAccountId,
        GITHUB_APP_PROVIDER_ID
      )
      return moveGithubApp(sessionId, accounts, (deps.now ?? Date.now)())
    },
    "github-account-upgrade"
  )
  return moved ? recheckGithubAppKey(moved.ref, moved.keyId, deps) : "refused"
}

/**
 * The account of an earlier version that stands for this installation, if there
 * is one. Each server counts its installations from one, so an account whose
 * credential no longer says where it belongs is only taken for github.com's.
 */
export async function unverifiedGithubAppAccount(
  pluginId: string,
  installationId: string,
  host: GithubHost
): Promise<IntegrationAccountRow | undefined> {
  for (const [sessionId, accounts] of await unverifiedSessions(GITHUB_APP_PROVIDER_ID)) {
    const account = accounts.find(
      (row) => row.pluginId === pluginId && row.remoteAccountId === installationId
    )
    if (!account) continue
    const stored = await loadStoredGithubApp(sessionId).catch(() => undefined)
    if ((stored?.host ?? GITHUB_DOT_COM).id === host.id) return account
  }
  return undefined
}

/** Gives an App account of an earlier version a key that works. Which installation it is stays. */
export async function signInToGithubAppAccount(
  integrationAccountId: string,
  given: GithubApp,
  deps: GithubAppDeps = {}
): Promise<IntegrationAccountRow> {
  const now = deps.now ?? Date.now
  return withAuthLock(
    LOCK,
    async () => {
      const [sessionId, accounts] = await accountsBeside(
        integrationAccountId,
        GITHUB_APP_PROVIDER_ID
      )
      const { app, found } = await verifyGithubApp(given, accounts[0].remoteAccountId, deps)
      const adopted = await adopt({
        providerId: GITHUB_APP_PROVIDER_ID,
        sessionId,
        identity: { label: found.owner },
        store: () => storeGithubAppKey(app, found),
        announce: (ref, keyId) => announceGithubAppKey(ref, keyId, app, found, "added", now()),
      })
      const account = adopted && (await getDb().integrationAccounts.get(integrationAccountId))
      if (!account) throw new Error(REMOVED)
      return account
    },
    "github-account-upgrade"
  )
}
