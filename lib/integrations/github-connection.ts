/**
 * Signing in to GitHub with a personal access token (ADR-0287).
 *
 * GitHub is asked once who the token belongs to, and only a clear answer
 * stores anything. The account is that person: a second token joins the same
 * connection, whatever name was typed. A token GitHub refuses stays out of use
 * until a person renews it or asks for a check.
 */
import type {
  AuthConnectionRef,
  AuthIdentityDescription,
} from "@cognia/plugin-contract/types/plugin/plugin-auth"
import {
  getAuthConnection,
  listAuthConnections,
  type AuthConnectionRow,
  type AuthKeyReach,
} from "@/lib/db/auth-connections"
import {
  appendIntegrationAudit,
  createIntegrationAccount,
  updateIntegrationAccount,
  wakeIntegrationActionJobs,
} from "@/lib/db/integrations"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { GITHUB_DOT_COM, parseGithubHost, type GithubHost } from "@/lib/github/host"
import { githubRetryAt } from "@/lib/github/rate-limit"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { getProvider } from "@/lib/plugin/auth/auth-provider-registry"
import {
  getConnectionManager,
  ReconnectIdentityMismatch,
  type ConnectionKeyUse,
} from "@/lib/plugin/auth/connection-manager"
import type { NewConnectionKey } from "@/lib/plugin/auth/connection-keys"
import { GithubAccessUnavailable, startGithubAccess } from "./github-access"
import {
  GITHUB_APP_PROVIDER_ID,
  GITHUB_INTEGRATION_ID,
  GITHUB_PAT_PROVIDER_ID,
  GITHUB_PLUGIN_ID,
  GITHUB_TOKEN_REFUSED,
} from "./github-account"
import { getRegisteredIntegration } from "./registry"

/** Not an OAuth client: it keeps these connections apart from ones an App makes for the same person. */
const PERSONAL_TOKEN_CLIENT_ID = "personal-access-token"
const VERIFY_TIMEOUT_MS = 30_000

export type GithubTokenProblem =
  /** Not a personal access token; GitHub was not asked. */
  | "malformed"
  /** 401: revoked, expired or mistyped. */
  | "refused"
  /** 403 without a limit, such as a suspended user or an address allow list. */
  | "blocked"
  /** GitHub asked to wait; `until` says for how long. */
  | "paused"
  | "offline"
  | "unexpected"
  /** The token is valid and belongs to someone else than the account it was given for. */
  | "other-person"

export class GithubTokenError extends Error {
  constructor(
    readonly problem: GithubTokenProblem,
    readonly detail: { status?: number; until?: number; login?: string } = {}
  ) {
    super(`GitHub token not accepted: ${problem}`)
    this.name = "GithubTokenError"
  }
}

export type GithubTokenFormat = "fine-grained" | "classic"

/**
 * What GitHub's prefixes say about a token, or undefined when it cannot be a
 * person's own. Asking GitHub about those would only count as a failed login.
 */
export function githubTokenFormat(token: string): GithubTokenFormat | undefined {
  if (!/^[\x21-\x7e]{20,}$/.test(token) || /^gh[sr]_/.test(token)) return undefined
  return token.startsWith("github_pat_") ? "fine-grained" : "classic"
}

/** `2027-03-01 08:00:00 UTC` or `… +0800`, which not every engine can parse as it is. */
function expiryOf(header: string | null): string | undefined {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (?:UTC|([+-]\d{2}):?(\d{2}))$/.exec(
    header?.trim() ?? ""
  )
  if (!match) return undefined
  const at = Date.parse(`${match[1]}T${match[2]}${match[3] ? `${match[3]}:${match[4]}` : "Z"}`)
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined
}

export interface VerifiedGithubToken {
  userId: string
  login: string
  format: GithubTokenFormat
  expiresAt?: string
}

type Fetch = (
  url: string,
  init: { headers: Record<string, string>; redirect: "error"; signal: AbortSignal }
) => Promise<Response>

export interface GithubConnectionDeps {
  fetch?: Fetch
  now?: () => number
}

const checking = new Map<string, Promise<VerifiedGithubToken>>()

/** One `GET /user`. Asking again while it runs waits for the same answer. */
export function verifyGithubToken(
  token: string,
  host: GithubHost = GITHUB_DOT_COM,
  deps: GithubConnectionDeps = {}
): Promise<VerifiedGithubToken> {
  const key = `${host.apiBaseUrl} ${token}`
  const running = checking.get(key)
  if (running) return running
  const check = askGithub(token, host, deps).finally(() => checking.delete(key))
  checking.set(key, check)
  return check
}

async function askGithub(
  token: string,
  host: GithubHost,
  deps: GithubConnectionDeps
): Promise<VerifiedGithubToken> {
  const format = githubTokenFormat(token)
  if (!format) throw new GithubTokenError("malformed")
  let response: Response
  let body: { id?: unknown; login?: unknown; message?: unknown }
  try {
    response = await (deps.fetch ?? proxyFetch)(`${host.apiBaseUrl}/user`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    })
  } catch {
    // The cause may quote the request; the token must not reach a log.
    throw new GithubTokenError("offline")
  }
  try {
    body = ((await response.json()) as typeof body | null) ?? {}
  } catch {
    body = {}
  }
  const { status } = response
  if (status === 401) throw new GithubTokenError("refused", { status })
  const until = githubRetryAt(
    {
      status,
      headers: response.headers,
      ...(typeof body.message === "string" ? { message: body.message } : {}),
    },
    (deps.now ?? Date.now)()
  )
  if (until !== undefined) throw new GithubTokenError("paused", { status, until })
  if (status === 403) throw new GithubTokenError("blocked", { status })
  if (
    !response.ok ||
    typeof body.id !== "number" ||
    !Number.isSafeInteger(body.id) ||
    body.id < 1 ||
    typeof body.login !== "string" ||
    !body.login
  )
    throw new GithubTokenError("unexpected", { status })
  const expiresAt = expiryOf(response.headers.get("github-authentication-token-expiration"))
  return {
    userId: String(body.id),
    login: body.login,
    format,
    ...(expiresAt ? { expiresAt } : {}),
  }
}

function personOf(found: VerifiedGithubToken, host: GithubHost): AuthIdentityDescription {
  return {
    issuer: host.webBaseUrl,
    clientId: PERSONAL_TOKEN_CLIENT_ID,
    principal: { id: found.userId, kind: "user" },
    accountLabel: found.login,
    // GitHub's scopes change with every token, and a change here would end the
    // account's grants. What a token reaches is stated on its key instead.
    scopes: [],
  }
}

/** The GitHub deployment a connection belongs to. */
export function githubHostOfConnection(row: Pick<AuthConnectionRow, "issuer">): GithubHost {
  const host = parseGithubHost(row.issuer)
  if (!host) throw new Error("The GitHub connection has no valid deployment")
  return host
}

/** The GitHub people connected here, the ones GitHub no longer accepts included. */
export async function listGithubConnections(): Promise<AuthConnectionRow[]> {
  const rows = await listAuthConnections(GITHUB_PAT_PROVIDER_ID)
  return rows.filter((row) => row.status !== "revoked" && row.status !== "tombstoned")
}

/** Every stored account of this person or App installation, in every plugin that uses it. */
export async function githubAccountsOfConnection(ref: string): Promise<IntegrationAccountRow[]> {
  return getDb()
    .integrationAccounts.where("providerId")
    .anyOf(GITHUB_PAT_PROVIDER_ID, GITHUB_APP_PROVIDER_ID)
    .filter((account) => account.connectionId === ref)
    .toArray()
}

/** An account is as usable as its connection; a stale word on it would keep readers away. */
export async function followGithubConnection(ref: string, now: number): Promise<void> {
  const row = await getAuthConnection(ref)
  if (!row?.keys) return
  const refused = !row.keys.some((key) => key.status === "valid")
  for (const account of await githubAccountsOfConnection(ref)) {
    // Another word on it, such as a missing permission, is not about the sign-in.
    if (!refused && account.health !== "revoked" && account.health !== "unknown") continue
    // An installation that is gone does not come back with a new key.
    if (!refused && account.installation) continue
    const health = refused ? ("revoked" as const) : ("healthy" as const)
    await updateIntegrationAccount(account.pluginId, account.id, {
      health,
      status: {
        health,
        checkedAt: new Date(now).toISOString(),
        ...(refused ? { code: GITHUB_TOKEN_REFUSED, recoveryAction: "reconnect" as const } : {}),
      },
    })
  }
}

/** Work that waited for a sign-in goes on now. */
export async function resumeGithubWork(ref: string): Promise<void> {
  await wakeIntegrationActionJobs((await githubAccountsOfConnection(ref)).map(({ id }) => id))
}

type TokenEvent = "added" | "renewed" | "removed" | "refused" | "restored"

export async function recordGithubToken(
  ref: string,
  event: TokenEvent,
  reach?: AuthKeyReach
): Promise<void> {
  const row = await getAuthConnection(ref)
  await appendIntegrationAudit({
    pluginId: GITHUB_PLUGIN_ID,
    integrationId: GITHUB_INTEGRATION_ID,
    accountId: (await githubAccountsOfConnection(ref)).find(
      (account) => account.pluginId === GITHUB_PLUGIN_ID
    )?.id,
    kind: `github.token.${event}`,
    outcome: event === "refused" ? "failed" : "succeeded",
    detail: { login: row?.accountLabel, ...(reach ? { reach } : {}) },
  })
}

/** Tells the accounts, the waiting work and the log about a token that was just stored. */
export async function announceGithubToken(
  ref: string,
  keyId: string,
  event: "added" | "renewed",
  now: number
): Promise<void> {
  await followGithubConnection(ref, now)
  await resumeGithubWork(ref)
  await recordGithubToken(ref, event, await reachOf(ref, keyId))
}

async function reachOf(ref: string, keyId: string): Promise<AuthKeyReach | undefined> {
  return (await getAuthConnection(ref))?.keys?.find((key) => key.id === keyId)?.reach
}

function patProvider() {
  const provider = getProvider(GITHUB_PAT_PROVIDER_ID)
  if (!provider) throw new Error("GitHub sign-in is not ready")
  return provider
}

/** Stores a token GitHub has just confirmed. `reconnect` refuses one of another person. */
export async function storeGithubToken(
  token: string,
  found: VerifiedGithubToken,
  host: GithubHost,
  key: Pick<NewConnectionKey, "reach" | "replaceKeyId" | "onSameReach">,
  reconnect?: string
): Promise<{ ref: AuthConnectionRef; keyId: string; created: boolean }> {
  try {
    return await getConnectionManager().connectKey(
      patProvider(),
      personOf(found, host),
      {
        ...key,
        secret: token,
        format: found.format,
        ...(found.expiresAt ? { expiresAt: found.expiresAt } : {}),
      },
      reconnect ? { reconnect: reconnect as AuthConnectionRef } : {}
    )
  } catch (error) {
    if (error instanceof ReconnectIdentityMismatch)
      throw new GithubTokenError("other-person", { login: found.login })
    throw error
  }
}

function assertNotPaused(row: AuthConnectionRow, now: number): void {
  if ((row.pausedUntil ?? 0) > now) throw new GithubTokenError("paused", { until: row.pausedUntil })
}

export interface ConnectGithubTokenInput {
  token: string
  host?: GithubHost
  /** Whose repositories a fine-grained token covers. A classic one always reaches everything. */
  reach?: AuthKeyReach
  /** The account a person opened to add or renew a token. */
  connectionRef?: string
  /** The token this one renews. */
  replaceKeyId?: string
  /** Who the caller expects; a valid token of anyone else is not stored. */
  expectedLogin?: string
}

export interface ConnectedGithubToken {
  account: IntegrationAccountRow
  connectionRef: string
  keyId: string
  login: string
  /** This person had no connection before. */
  created: boolean
}

/** Checks a token and connects it. When it cannot be, nothing is left behind. */
export async function connectGithubToken(
  input: ConnectGithubTokenInput,
  deps: GithubConnectionDeps = {}
): Promise<ConnectedGithubToken> {
  const now = deps.now ?? Date.now
  if (!getRegisteredIntegration(GITHUB_PLUGIN_ID, GITHUB_INTEGRATION_ID))
    throw new GithubAccessUnavailable()
  const token = input.token.trim()
  const target = input.connectionRef ? await getAuthConnection(input.connectionRef) : undefined
  if (input.connectionRef && !target) throw new Error("The GitHub account is no longer connected")
  if (target) assertNotPaused(target, now())
  const host = target ? githubHostOfConnection(target) : (input.host ?? GITHUB_DOT_COM)
  let found: VerifiedGithubToken
  try {
    found = await verifyGithubToken(token, host, deps)
  } catch (error) {
    if (target && error instanceof GithubTokenError && error.detail.until !== undefined)
      await getConnectionManager().pauseConnection(target.id, error.detail.until)
    throw error
  }
  if (input.expectedLogin && input.expectedLogin.toLowerCase() !== found.login.toLowerCase())
    throw new GithubTokenError("other-person", { login: found.login })
  const reach: AuthKeyReach =
    found.format === "classic" ? { kind: "all" } : (input.reach ?? { kind: "self" })
  const { ref, keyId, created } = await storeGithubToken(
    token,
    found,
    host,
    { reach, ...(input.replaceKeyId ? { replaceKeyId: input.replaceKeyId } : {}) },
    input.connectionRef
  )
  let known: boolean
  let account: IntegrationAccountRow
  try {
    known = (await githubAccountsOfConnection(ref)).some(
      ({ pluginId }) => pluginId === GITHUB_PLUGIN_ID
    )
    account = await createIntegrationAccount(GITHUB_PLUGIN_ID, {
      integrationId: GITHUB_INTEGRATION_ID,
      providerId: GITHUB_PAT_PROVIDER_ID,
      authSessionId: ref,
      connectionId: ref,
      remoteAccountId: found.userId,
      label: found.login,
    })
  } catch (error) {
    if (created) await getConnectionManager().disconnect(ref)
    throw error
  }
  // Reading comes with the connection. An account that is here already keeps
  // what a person decided, including to take it all away.
  if (!known) await startGithubAccess(account, "read")
  await announceGithubToken(ref, keyId, input.replaceKeyId ? "renewed" : "added", now())
  return {
    account: (await getDb().integrationAccounts.get(account.id)) ?? account,
    connectionRef: ref,
    keyId,
    login: found.login,
    created,
  }
}

/** Asks GitHub about one stored token because a person wants to know. */
export async function recheckGithubToken(
  ref: string,
  keyId: string,
  credentialContext: PersonalCredentialContext,
  deps: GithubConnectionDeps = {}
): Promise<"valid" | "refused"> {
  const now = deps.now ?? Date.now
  const manager = getConnectionManager()
  const row = await getAuthConnection(ref)
  if (!row) throw new Error("The GitHub account is no longer connected")
  assertNotPaused(row, now())
  const key = await manager.openConnectionKey(row.id, keyId, credentialContext)
  try {
    const found = await verifyGithubToken(key.secret, githubHostOfConnection(row), deps)
    if (found.userId !== row.principalId)
      throw new GithubTokenError("other-person", { login: found.login })
    const before = row.keys?.find((candidate) => candidate.id === keyId)
    await manager.confirmConnectionKey(row.id, key, {
      accountLabel: found.login,
      ...(found.expiresAt ? { expiresAt: found.expiresAt } : {}),
    })
    await followGithubConnection(ref, now())
    if (before?.status === "rejected") {
      await resumeGithubWork(ref)
      await recordGithubToken(ref, "restored", before.reach)
    }
    return "valid"
  } catch (error) {
    if (!(error instanceof GithubTokenError)) throw error
    if (error.detail.until !== undefined) await manager.pauseConnection(row.id, error.detail.until)
    if (error.problem !== "refused") throw error
    await refuseGithubToken(ref, key, now())
    return "refused"
  }
}

/** GitHub answered 401 for this token. It is out of use until a person acts. */
export async function refuseGithubToken(
  ref: string,
  use: ConnectionKeyUse,
  now = Date.now()
): Promise<void> {
  const current = (await getAuthConnection(ref))?.keys?.find((key) => key.id === use.id)
  // Several requests may have been under way; the first refusal says it all.
  if (current?.revision !== use.revision || current.status === "rejected") return
  await getConnectionManager().rejectConnectionKey(ref as AuthConnectionRef, use)
  await followGithubConnection(ref, now)
  await recordGithubToken(ref, "refused", current.reach)
}

export async function removeGithubToken(ref: string, keyId: string): Promise<void> {
  const reach = await reachOf(ref, keyId)
  await getConnectionManager().removeConnectionKey(ref as AuthConnectionRef, keyId)
  await followGithubConnection(ref, Date.now())
  await recordGithubToken(ref, "removed", reach)
}

/** A person says whose repositories a token taken over from an earlier version covers. */
export async function stateGithubTokenReach(
  ref: string,
  keyId: string,
  reach: AuthKeyReach
): Promise<void> {
  await getConnectionManager().stateKeyReach(ref as AuthConnectionRef, keyId, reach)
  await resumeGithubWork(ref)
}
