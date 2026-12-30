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
import { GithubPausedError, githubQuotaSpentUntil, githubRetryAt } from "@/lib/github/rate-limit"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import {
  ConnectionUnavailableError,
  getConnectionManager,
  type ConnectionKeyUse,
} from "@/lib/plugin/auth/connection-manager"
import {
  ConnectionKeyUnavailable,
  type ConnectionKeyTarget,
} from "@/lib/plugin/auth/connection-keys"
import { githubGitNeed, githubRequestNeed } from "./github-app-permissions"
import {
  GithubInstallationUnavailable,
  resentGithubTarget,
  shouldResendGithubRequest,
  type GithubResend,
} from "./github-app-tokens"
import { githubHostOfConnection, refuseGithubToken } from "./github-connection"

/** An account from an earlier version whose credential is not on a connection yet. */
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
  // A suspension ends without a word when its event does not reach this Host.
  const suspended =
    error instanceof GithubInstallationUnavailable && error.installation === "suspended"
  return suspended || needsGithubSignIn(error) ? now + SIGN_IN_RECHECK_MS : undefined
}

export type GithubTarget = Pick<ConnectionKeyTarget, "owner" | "access" | "need">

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

type CredentialAccount = Pick<IntegrationAccountRow, "id" | "connectionId" | "connectionKeyId">

/** The token for this account and target. Only a GitHub App may have to ask GitHub for one. */
export async function openGithubCredential(
  account: CredentialAccount,
  target: GithubTarget,
  authority: GithubAuthority
): Promise<GithubCredential> {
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
/** Where GitHub says which permissions a request takes. */
export const ACCEPTED_PERMISSIONS = "x-accepted-github-permissions"

/** An address below the API's root, without its query. */
function apiPath(url: URL, apiBaseUrl: string): string {
  const root = new URL(apiBaseUrl).pathname.replace(/\/$/, "")
  return root && url.pathname.startsWith(`${root}/`)
    ? url.pathname.slice(root.length)
    : url.pathname
}

/** Whose resource an API address names, and which repository, as far as it says. */
function addressed(path: string, query: URLSearchParams): { owner?: string; repository?: string } {
  const [root, owner, name] = path.split("/").filter(Boolean).map(decodeURIComponent)
  if (root === "repos" && owner)
    return { owner, ...(name ? { repository: `${owner}/${name}` } : {}) }
  if (root === "orgs" && owner) return { owner }
  if (root !== "search") return {}
  const places = [
    ...(query.get("q") ?? "").matchAll(/(?:^|\s)(?:repo|org|user):"?([^\s"/]+)(\/[^\s"]+)?/gi),
  ].map((match) => [match[1], match[2] ?? ""].map((part) => part.toLowerCase()))
  const only = (values: string[]) => (new Set(values).size === 1 ? values[0] : undefined)
  const found = only(places.map(([place]) => place))
  if (!found) return {}
  const repository = only(places.map((place) => place.join("")))
  return { owner: found, ...(repository?.includes("/") ? { repository } : {}) }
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
  /** The repository the caller works for, or only its owner, when the address names none. */
  about?: string
): GithubTarget {
  const method = (init.method ?? "GET").toUpperCase()
  const address = new URL(url)
  const graphql = /\/graphql$/.test(address.pathname)
  // GraphQL reads are POST requests too.
  const reads = READS.has(method) || (method === "POST" && graphql && !mayMutate(init.body))
  const path = apiPath(address, host.apiBaseUrl)
  const named = addressed(path, address.searchParams)
  const owner = named.owner ?? about?.split("/")[0]
  // Any other address without a repository is about more than the caller's.
  const repository = named.repository ?? (graphql && about?.includes("/") ? about : undefined)
  const permissions = graphql ? undefined : githubRequestNeed(path, reads)
  return {
    access: reads ? "read" : "write",
    ...(owner ? { owner } : {}),
    need: { ...(repository ? { repository } : {}), ...(permissions ? { permissions } : {}) },
  }
}

/** Cloning from a repository, or pushing to it. */
export function githubGitTarget(repository: string, access: "read" | "write"): GithubTarget {
  return {
    access,
    owner: repository.split("/")[0],
    need: { repository, permissions: githubGitNeed(access) },
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** A `fetch` that signs each request with this account. */
export function createGithubAccountFetch(
  account: CredentialAccount,
  authority: GithubAuthority,
  options: {
    /** The repository the caller works for, or only its owner. */
    about?: string
    host: GithubHost
    fetch?: (input: string, init: RequestInit) => Promise<Response>
  }
): FetchLike {
  const send = options.fetch ?? proxyFetch
  const origin = new URL(options.host.apiBaseUrl).origin
  return async (input, init = {}) => {
    if (new URL(input).origin !== origin)
      throw new Error("A GitHub account only signs requests to its own deployment")
    if (account.connectionId) await assertGithubNotPaused(account.connectionId)
    const target = githubRequestTarget(input, init, options.host, options.about)
    const tried: GithubResend = {}
    for (;;) {
      const wanted = resentGithubTarget(target, tried)
      const credential = await openGithubCredential(account, wanted, authority)
      const headers = new Headers(init.headers)
      headers.set("authorization", `Bearer ${credential.token}`)
      const response = await send(input, { ...init, headers })
      const { status, headers: answered } = response
      const answer = {
        status,
        headers: answered,
        message:
          status === 403 || status === 429
            ? githubRefusalMessage(status, await response.clone().text())
            : undefined,
        accepted: answered.get(ACCEPTED_PERMISSIONS),
      }
      if (await shouldResendGithubRequest(credential.token, wanted, answer, tried)) continue
      await noteGithubAnswer(credential.connection, answer)
      return response
    }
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
