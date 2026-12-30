/**
 * Every API request with a connected GitHub account goes through here
 * (ADR-0287).
 *
 * The token is chosen for each request, by the owner in its address, so a
 * renewed token counts at once and a refused one is never sent again. Before a
 * request the account's wait is respected; after it, a refusal and a limit are
 * kept on the connection, where every window and the next start see them.
 */
import type { AuthConnectionRef } from "@cognia/plugin-contract/types/plugin/plugin-auth"
import type { IntegrationBotBindingRef } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { getAuthConnection } from "@/lib/db/auth-connections"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  PersonalCredentialRefusedError,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
import type { GithubHost } from "@/lib/github/host"
import { githubQuotaSpentUntil, githubRetryAt } from "@/lib/github/rate-limit"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { getProvider } from "@/lib/plugin/auth/auth-provider-registry"
import {
  ConnectionUnavailableError,
  getConnectionManager,
  type ConnectionKeyUse,
} from "@/lib/plugin/auth/connection-manager"
import {
  ConnectionKeyUnavailable,
  type ConnectionKeyTarget,
} from "@/lib/plugin/auth/connection-keys"
import { GITHUB_PAT_PROVIDER_ID } from "./github-account"
import { githubHostForSession } from "./github-auth"
import { githubHostOfConnection, refuseGithubToken } from "./github-connection"

/** GitHub asked this person's requests to wait; none was sent. */
export class GithubPausedError extends Error {
  readonly retryAfterMs: number
  constructor(
    readonly until: number,
    now = Date.now()
  ) {
    super(`GitHub asked this account to wait until ${new Date(until).toISOString()}`)
    this.name = "GithubPausedError"
    this.retryAfterMs = Math.max(0, until - now)
  }
}

/** An account from an earlier version whose token GitHub has not confirmed yet. */
export class GithubAccountUnverified extends Error {
  constructor(readonly integrationAccountId: string) {
    super("This GitHub account has not been checked yet; sign in to it again")
    this.name = "GithubAccountUnverified"
  }
}

/** Why a connected account cannot be used until a person does something about it. */
export function needsGithubSignIn(error: unknown): boolean {
  return (
    error instanceof GithubAccountUnverified ||
    (error instanceof ConnectionKeyUnavailable && error.reason === "key-rejected")
  )
}

const SIGN_IN_RECHECK_MS = 15 * 60_000

/**
 * When queued work may look again after a request that was not sent. Undefined
 * when waiting changes nothing, such as a token for the owner that is missing.
 */
export function githubWaitUntil(error: unknown, now = Date.now()): number | undefined {
  if (error instanceof GithubPausedError) return error.until
  return needsGithubSignIn(error) ? now + SIGN_IN_RECHECK_MS : undefined
}

export type GithubTarget = Pick<ConnectionKeyTarget, "owner" | "access">

/** Who the request acts for: a person's run, or a Bot through the account bound to it. */
export type GithubAuthority =
  | { credentialContext?: PersonalCredentialContext }
  | { bot: { pluginId: string; binding: IntegrationBotBindingRef } }

export interface GithubCredential {
  token: string
  host: GithubHost
  /** Set for a connection with keys; a refusal then names the exact token. */
  connection?: { ref: string; key: ConnectionKeyUse }
}

type CredentialAccount = Pick<
  IntegrationAccountRow,
  "id" | "providerId" | "authSessionId" | "connectionId" | "connectionKeyId"
>

/** The token for this account and target, without asking GitHub anything. */
export async function openGithubCredential(
  account: CredentialAccount,
  target: GithubTarget,
  authority: GithubAuthority,
  /** The App account's deployment, when the caller already read it. */
  knownHost?: GithubHost
): Promise<GithubCredential> {
  if (account.providerId !== GITHUB_PAT_PROVIDER_ID) {
    const host = knownHost ?? (await githubHostForSession(account.authSessionId))
    const provider = getProvider(account.providerId)
    if (!host) throw new Error("The GitHub account's deployment is unknown")
    if (!provider?.resolveRequestCredential)
      throw new Error(`Auth provider "${account.providerId}" cannot resolve a credential`)
    const { accessToken } = await provider.resolveRequestCredential(account.authSessionId, {
      connectorAccountId: account.id,
      origin: new URL(host.apiBaseUrl).origin,
    })
    if (!accessToken) throw new Error("The GitHub account has no usable credential")
    return { token: accessToken, host }
  }
  if (!account.connectionId) throw new GithubAccountUnverified(account.id)
  const ref = account.connectionId as AuthConnectionRef
  const wanted = githubKeyTarget(account, target)
  const manager = getConnectionManager()
  const { accessToken, key } =
    "bot" in authority
      ? await manager.getCredentialsForBotBinding(
          ref,
          authority.bot.pluginId,
          authority.bot.binding,
          wanted
        )
      : await manager.getCredentials(ref, {
          credentialContext: authority.credentialContext,
          target: wanted,
        })
  const row = await getAuthConnection(ref)
  if (!row) throw new Error("The GitHub account is no longer connected")
  return {
    token: accessToken,
    host: githubHostOfConnection(row),
    ...(key ? { connection: { ref, key } } : {}),
  }
}

/** An account that was merged into a connection keeps preferring the token it came with. */
export function githubKeyTarget(
  account: Pick<IntegrationAccountRow, "connectionKeyId">,
  target: GithubTarget
): ConnectionKeyTarget {
  return {
    ...target,
    ...(account.connectionKeyId ? { preferKeyId: account.connectionKeyId } : {}),
  }
}

export async function assertGithubNotPaused(ref: string, now = Date.now()): Promise<void> {
  const until = (await getAuthConnection(ref))?.pausedUntil
  if (until !== undefined && until > now) throw new GithubPausedError(until, now)
}

export interface GithubAnswer {
  status: number
  headers: Headers | Record<string, string | undefined>
  /** The `message` of a refused request's body. */
  message?: string
}

/** Keeps what GitHub's answer says about the token and the person's quota. */
export async function noteGithubAnswer(
  connection: GithubCredential["connection"],
  answer: GithubAnswer,
  now = Date.now()
): Promise<void> {
  if (!connection) return
  if (answer.status === 401) return refuseGithubToken(connection.ref, connection.key, now)
  const until = githubRetryAt(answer, now) ?? githubQuotaSpentUntil(answer.headers, now)
  if (until !== undefined)
    await getConnectionManager().pauseConnection(connection.ref as AuthConnectionRef, until)
}

/** The `message` GitHub puts in the body of a refused request. */
export function githubRefusalMessage(status: number, body: string): string | undefined {
  if (status !== 403 && status !== 429) return undefined
  try {
    const { message } = (JSON.parse(body) as { message?: unknown } | null) ?? {}
    return typeof message === "string" ? message : undefined
  } catch {
    return undefined
  }
}

const READS = new Set(["GET", "HEAD", "OPTIONS"])

/** Whose resource an API address names, as far as the address says. */
export function githubRequestOwner(url: string, apiBaseUrl: string): string | undefined {
  const { pathname, searchParams } = new URL(url)
  const root = new URL(apiBaseUrl).pathname.replace(/\/$/, "")
  const path = root && pathname.startsWith(`${root}/`) ? pathname.slice(root.length) : pathname
  const named = /^\/(?:repos|orgs)\/([^/]+)/.exec(path)?.[1]
  if (named) return decodeURIComponent(named)
  if (!path.startsWith("/search/")) return undefined
  const owners = [
    ...(searchParams.get("q") ?? "").matchAll(/(?:^|\s)(?:repo|org|user):"?([^\s"/]+)/gi),
  ].map((match) => match[1].toLowerCase())
  return new Set(owners).size === 1 ? owners[0] : undefined
}

/** A document that cannot be read may change something as well. */
function mayMutate(body: unknown): boolean {
  try {
    const { query } = JSON.parse(String(body)) as { query?: unknown }
    if (typeof query !== "string") return true
    const text = /"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|#.*/g
    return /\bmutation\b/.test(query.replace(text, ""))
  } catch {
    return true
  }
}

export function githubRequestTarget(
  url: string,
  init: { method?: string; body?: unknown },
  host: Pick<GithubHost, "apiBaseUrl">,
  /** The repository owner the caller works for, when the address does not name one. */
  owner?: string
): GithubTarget {
  const method = (init.method ?? "GET").toUpperCase()
  // GraphQL reads are POST requests too.
  const reads =
    READS.has(method) ||
    (method === "POST" && /\/graphql$/.test(new URL(url).pathname) && !mayMutate(init.body))
  const named = githubRequestOwner(url, host.apiBaseUrl) ?? owner
  return { access: reads ? "read" : "write", ...(named ? { owner: named } : {}) }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** A `fetch` that signs each request with this account. */
export function createGithubAccountFetch(
  account: CredentialAccount,
  authority: GithubAuthority,
  options: { owner?: string; host: GithubHost; fetch?: FetchLike }
): FetchLike {
  const send = options.fetch ?? proxyFetch
  const origin = new URL(options.host.apiBaseUrl).origin
  return async (input, init = {}) => {
    if (new URL(input).origin !== origin)
      throw new Error("A GitHub account only signs requests to its own deployment")
    if (account.connectionId) await assertGithubNotPaused(account.connectionId)
    const credential = await openGithubCredential(
      account,
      githubRequestTarget(input, init, options.host, options.owner),
      authority,
      options.host
    )
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${credential.token}`)
    const response = await send(input, { ...init, headers })
    const { status } = response
    await noteGithubAnswer(credential.connection, {
      status,
      headers: response.headers,
      message:
        status === 403 || status === 429
          ? githubRefusalMessage(status, await response.clone().text())
          : undefined,
    })
    return response
  }
}

export interface GithubRefusalAnswer {
  status: 401 | 403
  headers: Record<string, string>
  message: string
}

/**
 * Why nothing was sent, as the answer GitHub itself would have given. Code
 * written against GitHub already knows what to do with a 401 or a wait.
 */
export function githubRefusalAnswer(error: unknown): GithubRefusalAnswer | undefined {
  if (error instanceof GithubPausedError)
    return {
      status: 403,
      headers: { "retry-after": String(Math.ceil(error.retryAfterMs / 1000)) },
      message: error.message,
    }
  if (error instanceof ConnectionKeyUnavailable || error instanceof GithubAccountUnverified)
    return { status: needsGithubSignIn(error) ? 401 : 403, headers: {}, message: error.message }
  return undefined
}

/**
 * The same for Octokit, which takes a thrown error for a server fault and
 * tries again. A refusal made here has to look like an answer.
 */
export function createGithubOctokitFetch(
  ...[account, authority, options]: Parameters<typeof createGithubAccountFetch>
): typeof globalThis.fetch {
  const send = createGithubAccountFetch(account, authority, options)
  return async (input, init) => {
    try {
      return await send(
        typeof input === "string" ? input : "url" in input ? input.url : input.href,
        init
      )
    } catch (error) {
      const answer =
        githubRefusalAnswer(error) ??
        (error instanceof ConnectionUnavailableError ||
        error instanceof PersonalCredentialRefusedError
          ? { status: 401, headers: {}, message: error.message }
          : undefined)
      if (!answer) throw error
      return new Response(JSON.stringify({ message: answer.message }), {
        status: answer.status,
        headers: { "content-type": "application/json", ...answer.headers },
      })
    }
  }
}
