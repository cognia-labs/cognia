/**
 * When GitHub wants to be asked again.
 *
 * GitHub answers a spent quota with 429 or 403, and a 403 also means "not
 * allowed", so the status alone does not say which it was. Limits are counted
 * per user: the wait applies to every request of the same person.
 */

type HeaderSource = Headers | Record<string, string | undefined>

export interface GithubLimitAnswer {
  status?: number
  headers?: HeaderSource
  /** The `message` of the response body. */
  message?: string
}

/** GitHub asked this identity's requests to wait; none was sent. */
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

const UNSTATED_WAIT_MS = 60_000
/** GitHub refuses even good credentials for a while after repeated bad ones, and names no time. */
const LOGIN_LIMIT_WAIT_MS = 15 * 60_000
const LONGEST_WAIT_MS = 24 * 60 * 60_000

function reader(headers: HeaderSource | undefined): (name: string) => string | undefined {
  if (!headers) return () => undefined
  if (typeof (headers as Headers).get === "function")
    return (name) => (headers as Headers).get(name) ?? undefined
  const folded = new Map(
    Object.entries(headers as Record<string, string | undefined>).map(([key, value]) => [
      key.toLowerCase(),
      value,
    ])
  )
  return (name) => folded.get(name)
}

function resetAt(header: (name: string) => string | undefined): number | undefined {
  const seconds = Number(header("x-ratelimit-reset"))
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined
}

const capped = (at: number, now: number) => Math.min(Math.max(at, now), now + LONGEST_WAIT_MS)

/** Epoch ms until which a refused request must wait, or undefined when it was not a limit. */
export function githubRetryAt(answer: GithubLimitAnswer, now = Date.now()): number | undefined {
  if (answer.status !== 429 && answer.status !== 403) return undefined
  const header = reader(answer.headers)
  const message = answer.message ?? ""
  const loginLimit = /maximum number of login attempts/i.test(message)
  const retryAfter = header("retry-after")?.trim()
  const spent = header("x-ratelimit-remaining") === "0"
  if (
    answer.status === 403 &&
    !retryAfter &&
    !spent &&
    !loginLimit &&
    !/rate limit|abuse detection/i.test(message)
  )
    return undefined
  if (retryAfter) {
    const at = /^\d+(?:\.\d+)?$/.test(retryAfter)
      ? now + Number(retryAfter) * 1000
      : Date.parse(retryAfter)
    if (Number.isFinite(at) && at >= now) return capped(at, now)
  }
  if (loginLimit) return now + LOGIN_LIMIT_WAIT_MS
  const reset = resetAt(header)
  return reset !== undefined && reset >= now ? capped(reset, now) : now + UNSTATED_WAIT_MS
}

/**
 * Epoch ms until which the quota an answered request belongs to is used up.
 * Search has its own small quota that refills within a minute, so running it
 * down says nothing about the rest.
 */
export function githubQuotaSpentUntil(
  headers: HeaderSource | undefined,
  now = Date.now()
): number | undefined {
  const header = reader(headers)
  if (header("x-ratelimit-remaining") !== "0") return undefined
  const resource = header("x-ratelimit-resource")
  if (resource !== undefined && resource !== "core" && resource !== "graphql") return undefined
  const reset = resetAt(header)
  return reset !== undefined && reset > now ? capped(reset, now) : undefined
}
