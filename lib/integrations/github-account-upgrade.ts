/**
 * Accounts from before ADR-0287 kept a token GitHub was never asked about,
 * under a name somebody typed. Each is checked once, one after the other, and
 * joins the connection of the person GitHub names. The account itself stays:
 * its subscriptions, webhooks, Bots and waiting work go on, and it may still
 * do what it could do.
 *
 * GitHub counts refused sign-ins against the address they come from. So a
 * refused token is not sent a second time, whatever happens afterwards; only a
 * person can ask for that.
 */
import { loggers } from "@cognia/logging"
import { getAuthConnection, type AuthKeyReach } from "@/lib/db/auth-connections"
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
  GITHUB_CHECK_PAUSED,
  GITHUB_PAT_PROVIDER_ID,
  GITHUB_TOKEN_REFUSED,
  githubCheckPausedUntil,
  isUnverifiedGithubAccount,
} from "./github-account"
import { loadStoredGithubToken, type StoredGithubToken } from "./github-auth"
import {
  announceGithubToken,
  GithubTokenError,
  listGithubConnections,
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

/** Accounts nobody checked yet, by the session their token is stored under, oldest first. */
async function unverifiedSessions(): Promise<Map<string, IntegrationAccountRow[]>> {
  const rows = await getDb()
    .integrationAccounts.where("providerId")
    .equals(GITHUB_PAT_PROVIDER_ID)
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
async function moveBackupCredential(sessionId: string, ref: string): Promise<void> {
  const { getBackupDestinationsSettings, updateBackupDestinationsSettings } =
    await import("@/lib/data/destinations/config")
  const uses = (credential: unknown) => {
    const used = credential as { kind?: string; providerId?: string; sessionId?: string }
    return (
      used?.kind === "auth-session" &&
      used.providerId === GITHUB_PAT_PROVIDER_ID &&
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
            credential: {
              kind: "auth-session",
              providerId: GITHUB_PAT_PROVIDER_ID,
              sessionId: ref,
            },
          },
        }
      : current
  )
}

interface Adoption {
  sessionId: string
  token: string
  found: VerifiedGithubToken
  host: GithubHost
  reach: AuthKeyReach
  now: number
}

/**
 * Moves the accounts of one session to the person's connection. Each step can
 * run again until the accounts themselves have moved, which is why they go
 * after everything that would otherwise be left halfway. The old token goes
 * last. Undefined when a person removed the accounts while GitHub was asked:
 * then their token is not kept either.
 */
async function adopt({
  sessionId,
  token,
  found,
  host,
  reach,
  now,
}: Adoption): Promise<{ ref: string; keyId: string } | undefined> {
  const accounts = (await unverifiedSessions()).get(sessionId)
  if (!accounts) return undefined
  const known = new Set(
    (await listGithubConnections()).flatMap(({ keys = [] }) => keys.map(({ id }) => id))
  )
  const stored = await storeGithubToken(token, found, host, {
    // A classic token reaches everything. Whose repositories a fine-grained one
    // covers cannot be asked, so it stays open until a person says.
    reach: found.format === "classic" ? { kind: "all" } : reach,
    onSameReach: "keep",
  })
  const { ref } = stored
  await moveBackupCredential(sessionId, ref)
  const connectionRevision = (await getAuthConnection(ref))!.revision
  const moved: IntegrationAccountRow[] = []
  for (const { pluginId, id } of accounts)
    try {
      moved.push(
        await bindIntegrationAccountConnection(pluginId, id, ref, {
          authSessionId: ref,
          // The Host's own provider; rows from before it was recorded say nothing.
          providerOwnerPluginId: null,
          remoteAccountId: found.userId,
          label: found.login,
          connectionKeyId: stored.keyId,
          accessWhenReady: "full",
          connectionRevision,
        })
      )
    } catch (error) {
      if (await getDb().integrationAccounts.get(id)) throw error
    }
  if (!moved.length) {
    await moveBackupCredential(ref, sessionId)
    if (stored.created) await getConnectionManager().disconnect(stored.ref)
    else if (!known.has(stored.keyId))
      await getConnectionManager().removeConnectionKey(stored.ref, stored.keyId)
    return undefined
  }
  await refreshGithubAccess(moved)
  await announceGithubToken(ref, stored.keyId, "added", now)
  await getProvider(GITHUB_PAT_PROVIDER_ID)?.removeSession?.(sessionId)
  return { ref, keyId: stored.keyId }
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
  await adopt({ sessionId, token, found, host, reach: { kind: "unknown" }, now: now() })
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
  const due = async () => {
    const sessions = await unverifiedSessions()
    if (pausedUntil(sessions) > now()) return []
    return [...sessions].filter(
      ([sessionId, accounts]) =>
        !unclear.has(sessionId) &&
        !accounts.some(wasRefused) &&
        (!options.waitForPlugins || accounts.every(integrationRuns))
    )
  }
  if (!getProvider(GITHUB_PAT_PROVIDER_ID) || !(await due()).length) return
  await withAuthLock(
    LOCK,
    async () => {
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
  integrationAccountId: string
): Promise<[string, IntegrationAccountRow[]]> {
  for (const [sessionId, accounts] of await unverifiedSessions())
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
      if (!(await adopt({ ...stored, sessionId, found, reach: { kind: "unknown" }, now: now() })))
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
      const adopted = await adopt({ sessionId, token, found, host, reach, now: now() })
      if (!adopted) throw new Error(REMOVED)
      return { ...adopted, login: found.login }
    },
    "github-account-upgrade"
  )
}
