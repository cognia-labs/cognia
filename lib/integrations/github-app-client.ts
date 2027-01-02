/** Asking GitHub as an App itself, with a token its private key signs for each request. */
import type { GithubHost } from "@/lib/github/host"
import { githubRetryAt } from "@/lib/github/rate-limit"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { createGithubAppJwt, GithubAppKeyMalformed } from "./github-app-key"

const REQUEST_TIMEOUT_MS = 30_000

export type GithubAppProblem =
  /** Not a private key; GitHub was not asked. */
  | "malformed"
  /** 401: the key was deleted at GitHub, or belongs to another App. */
  | "refused"
  /** This computer's clock is too far off for GitHub, and GitHub's own time is not known. */
  | "clock"
  /** 404: the App has no such installation. */
  | "not-installed"
  | "suspended"
  /** 403 without a limit. */
  | "blocked"
  /** GitHub asked to wait; `until` says for how long. */
  | "paused"
  | "offline"
  | "unexpected"

export class GithubAppError extends Error {
  readonly status?: number
  readonly until?: number
  readonly requestId?: string
  readonly retryAfter?: string
  constructor(
    readonly problem: GithubAppProblem,
    detail: { status?: number; until?: number; requestId?: string; retryAfter?: string } = {}
  ) {
    super(`GitHub App request failed: ${problem}`)
    this.name = "GithubAppError"
    Object.assign(this, detail)
  }
}

export interface GithubApp {
  appId: number
  host: GithubHost
  privateKey: string
}

export interface GithubAppDeps {
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  now?: () => number
}

export interface GithubAppAnswer<T> {
  status: number
  headers: Record<string, string>
  data: T
}

/** How far GitHub's clock is ahead of this one, by deployment, once GitHub complained. */
const clockAhead = new Map<string, number>()

/** When GitHub last refused this clock without a readable time of its own, by deployment. */
const clockRefusedAt = new Map<string, number>()
/** GitHub counts refused sign-ins, and an unchanged clock is refused again. */
const CLOCK_RETRY_MS = 60_000

export function __resetGithubAppClockForTesting(): void {
  clockAhead.clear()
  clockRefusedAt.clear()
}

const messageOf = (data: unknown) => {
  const { message } = (data ?? {}) as { message?: unknown }
  return typeof message === "string" ? message : ""
}

const isClockComplaint = ({ status, data }: GithubAppAnswer<unknown>) =>
  status === 401 && /'(?:Expiration time|Issued at)' claim/i.test(messageOf(data))

/** One request as the App. Any answer of GitHub is returned as it is. */
export async function askGithubAsApp<T>(
  app: GithubApp,
  path: string,
  init: { method?: string; body?: unknown } = {},
  deps: GithubAppDeps = {}
): Promise<GithubAppAnswer<T>> {
  const now = deps.now ?? Date.now
  // A clock somebody has set since is far from the time noted.
  if (Math.abs(now() - (clockRefusedAt.get(app.host.id) ?? NaN)) < CLOCK_RETRY_MS)
    throw new GithubAppError("clock")
  const ask = async (): Promise<GithubAppAnswer<T>> => {
    let jwt: string
    try {
      jwt = await createGithubAppJwt(
        app.appId,
        app.privateKey,
        now() + (clockAhead.get(app.host.id) ?? 0)
      )
    } catch (error) {
      throw error instanceof GithubAppKeyMalformed ? new GithubAppError("malformed") : error
    }
    try {
      const response = await (deps.fetch ?? proxyFetch)(`${app.host.apiBaseUrl}${path}`, {
        method: init.method ?? "GET",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${jwt}`,
          "x-github-api-version": "2022-11-28",
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      const text = await response.text()
      const json = response.headers.get("content-type")?.includes("application/json") && text
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        data: (json ? JSON.parse(text) : text) as T,
      }
    } catch {
      // The cause may quote the request; the signed token must not reach a log.
      throw new GithubAppError("offline")
    }
  }
  let answer = await ask()
  const theirs = Date.parse(answer.headers.date ?? "")
  if (isClockComplaint(answer) && Number.isFinite(theirs)) {
    clockAhead.set(app.host.id, theirs - now())
    answer = await ask()
  }
  if (isClockComplaint(answer)) clockRefusedAt.set(app.host.id, now())
  else clockRefusedAt.delete(app.host.id)
  return answer
}

/** Why GitHub did not do what the App asked for. */
export function githubAppFailure(answer: GithubAppAnswer<unknown>, now: number): GithubAppError {
  const { status, headers, data } = answer
  const message = messageOf(data)
  const until = githubRetryAt({ status, headers, message }, now)
  const problem: GithubAppProblem = isClockComplaint(answer)
    ? "clock"
    : status === 401
      ? "refused"
      : until !== undefined
        ? "paused"
        : status === 404
          ? "not-installed"
          : status === 403
            ? /suspended/i.test(message)
              ? "suspended"
              : "blocked"
            : "unexpected"
  return new GithubAppError(problem, {
    status,
    ...(until === undefined ? {} : { until }),
    ...(headers["x-github-request-id"] ? { requestId: headers["x-github-request-id"] } : {}),
    ...(headers["retry-after"] ? { retryAfter: headers["retry-after"] } : {}),
  })
}

export type GithubPermissions = Readonly<Record<string, string>>

export interface GithubInstallation {
  id: string
  /** The person or organization the App is installed for. */
  owner: string
  avatarUrl?: string
  /** What the owner lets the App do, by permission. */
  permissions: GithubPermissions
  suspended: boolean
  /** When it last changed, in seconds. Events carry the same. */
  updatedAt?: number
}

/** GitHub gives the time as seconds in events and as an ISO time in its API. */
export function githubInstallationTime(installation: unknown): number | undefined {
  const value =
    installation && typeof installation === "object" && "updated_at" in installation
      ? installation.updated_at
      : undefined
  const seconds = typeof value === "string" ? Date.parse(value) / 1000 : value
  return typeof seconds === "number" && Number.isFinite(seconds) ? seconds : undefined
}

interface InstallationAnswer {
  id?: unknown
  account?: { login?: unknown; slug?: unknown; avatar_url?: unknown } | null
  permissions?: Record<string, unknown> | null
  suspended_at?: unknown
  updated_at?: unknown
}

function installationOf(answer: InstallationAnswer | null): GithubInstallation | undefined {
  const { id, account, permissions, suspended_at } = answer ?? {}
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return undefined
  // An enterprise has a slug where people and organizations have a login.
  const owner = [account?.login, account?.slug].find((name) => typeof name === "string" && name)
  const updatedAt = githubInstallationTime(answer)
  return {
    id: String(id),
    owner: (owner as string | undefined) ?? String(id),
    ...(typeof account?.avatar_url === "string" ? { avatarUrl: account.avatar_url } : {}),
    permissions: Object.fromEntries(
      Object.entries(permissions ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string"
      )
    ),
    suspended: !!suspended_at,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
}

/** What GitHub says about one installation of the App. */
export async function readGithubInstallation(
  app: GithubApp,
  installationId: string,
  deps: GithubAppDeps = {}
): Promise<GithubInstallation> {
  const answer = await askGithubAsApp<InstallationAnswer>(
    app,
    `/app/installations/${encodeURIComponent(installationId)}`,
    {},
    deps
  )
  const found = answer.status === 200 ? installationOf(answer.data) : undefined
  if (!found) throw githubAppFailure(answer, (deps.now ?? Date.now)())
  return found
}

/** Everywhere the App is installed. */
export async function listGithubInstallations(
  app: GithubApp,
  deps: GithubAppDeps = {}
): Promise<GithubInstallation[]> {
  const found: GithubInstallation[] = []
  for (let page = 1; ; page += 1) {
    const answer = await askGithubAsApp<InstallationAnswer[]>(
      app,
      `/app/installations?per_page=100&page=${page}`,
      {},
      deps
    )
    if (answer.status !== 200 || !Array.isArray(answer.data))
      throw githubAppFailure(answer, (deps.now ?? Date.now)())
    found.push(...answer.data.flatMap((item) => installationOf(item) ?? []))
    if (answer.data.length < 100) return found
  }
}
