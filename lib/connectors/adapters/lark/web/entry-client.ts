/**
 * Client logic behind `/lark/entry` (plan 2026-07-24 P3.2/P3.3).
 *
 * Kept out of the page component so the whole flow is unit-testable:
 * capture the SSO fragment → require a live session (else compute the login
 * bounce) → POST the entry/surface token to the companion's resolve endpoint
 * → poll async surface resolutions → produce one terminal outcome the page
 * renders or navigates on.
 */

import {
  buildLarkLoginUrl,
  captureLarkSessionFromLocation,
  clearLarkWebSession,
  decodeJwtPayload,
  getLarkWebSession,
} from "./session"
import { resolveConnectorApiBase } from "@/lib/connectors/server-transport"

export type LarkEntryOutcome =
  | { kind: "navigate"; conversationKey: string; sessionId?: string }
  | { kind: "login"; loginUrl: string }
  | {
      kind: "error"
      code:
        | "entry_missing"
        | "entry_expired"
        | "entry_consumed"
        | "feature_disabled"
        | "forbidden"
        | "membership_check_failed"
        | "session_expired"
        | "surface_disabled"
        | "unbound"
        | "resolve_failed"
        | "timeout"
    }

export interface ResolveLarkEntryOptions {
  /** `location.search` of the entry page. */
  search: string
  /** Path + search used as the SSO return target. */
  returnTo: string
  /** Companion origin; empty string = same origin. */
  apiBase?: string
  fetchFn?: typeof fetch
  /** Poll cadence/budget — injectable for tests. */
  pollIntervalMs?: number
  pollBudgetMs?: number
  sleep?: (ms: number) => Promise<void>
}

function deniedCode(status: number, body: { error?: string }): LarkEntryOutcome {
  if (status === 410) return { kind: "error", code: "entry_expired" }
  if (status === 409) return { kind: "error", code: "entry_consumed" }
  if (status === 403) {
    return body.error === "principal_unbound"
      ? { kind: "error", code: "unbound" }
      : { kind: "error", code: "forbidden" }
  }
  return { kind: "error", code: "resolve_failed" }
}

function sessionMatchesTokenContext(
  session: string,
  tokenPayload: Record<string, unknown> | null
): boolean {
  const sessionPayload = decodeJwtPayload(session)
  if (!sessionPayload || !tokenPayload) return true
  const tokenAdapter = typeof tokenPayload.adapter_id === "string" ? tokenPayload.adapter_id : ""
  const sessionAdapter =
    typeof sessionPayload.adapter_id === "string" ? sessionPayload.adapter_id : ""
  if (tokenAdapter && sessionAdapter && tokenAdapter !== sessionAdapter) return false
  const tokenApp = typeof tokenPayload.app === "string" ? tokenPayload.app : ""
  const sessionApp = typeof sessionPayload.app === "string" ? sessionPayload.app : ""
  if (tokenApp && sessionApp && tokenApp !== sessionApp) return false
  const tokenTenant = typeof tokenPayload.tk === "string" ? tokenPayload.tk : ""
  const sessionTenant = typeof sessionPayload.tk === "string" ? sessionPayload.tk : ""
  if (tokenTenant && sessionTenant && tokenTenant !== sessionTenant) return false
  return true
}

function mapPollError(error: string | undefined): LarkEntryOutcome {
  if (!error) return { kind: "error", code: "resolve_failed" }
  if (error === "principal_unbound") return { kind: "error", code: "unbound" }
  if (error === "surface_disabled") return { kind: "error", code: "surface_disabled" }
  if (error === "feature_disabled") return { kind: "error", code: "feature_disabled" }
  if (error === "membership_check_failed") {
    return { kind: "error", code: "membership_check_failed" }
  }
  if (
    error === "membership_denied" ||
    error === "principal_principal_disabled" ||
    error === "principal_tenant_disabled" ||
    error === "principal_cross_account"
  ) {
    return { kind: "error", code: "forbidden" }
  }
  return { kind: "error", code: "resolve_failed" }
}

export async function resolveLarkEntry(
  options: ResolveLarkEntryOptions
): Promise<LarkEntryOutcome> {
  // `globalThis` access keeps this evaluable in environments without fetch
  // (older jsdom) — the paths that never fetch still work there.
  const fetchFn = options.fetchFn ?? (globalThis.fetch as typeof fetch | undefined)
  const apiBase = options.apiBase ?? resolveConnectorApiBase()
  const params = new URLSearchParams(options.search)
  const entryToken = params.get("entry")
  const surfaceToken = params.get("surface")
  const token = entryToken ?? surfaceToken
  if (!token) return { kind: "error", code: "entry_missing" }

  const tokenPayload = decodeJwtPayload(token)
  const tokenAdapterId =
    typeof tokenPayload?.adapter_id === "string" && tokenPayload.adapter_id
      ? tokenPayload.adapter_id
      : undefined

  captureLarkSessionFromLocation()
  let session = getLarkWebSession(Date.now(), tokenAdapterId) ?? getLarkWebSession()
  if (session && !sessionMatchesTokenContext(session, tokenPayload)) {
    // WebView switched Feishu apps/tenants within the same tab (F12): drop the
    // mismatched session and re-authenticate against the target app.
    clearLarkWebSession()
    session = null
  }
  if (!session) {
    // The adapter id rides inside the (unverified) token payload purely so
    // the login bounce can target the right Lark app.
    if (!tokenAdapterId) {
      return { kind: "error", code: "resolve_failed" }
    }
    return {
      kind: "login",
      loginUrl: buildLarkLoginUrl(apiBase, tokenAdapterId, options.returnTo),
    }
  }

  if (!fetchFn) return { kind: "error", code: "resolve_failed" }
  const requestTimeoutMs = 10_000
  const resolveController = new AbortController()
  let resolveTimer: ReturnType<typeof setTimeout> | undefined
  let response: Response | null
  try {
    response = await new Promise<Response | null>((resolve) => {
      resolveTimer = setTimeout(() => {
        resolveController.abort()
        resolve(null)
      }, requestTimeoutMs)
      Promise.resolve(
        fetchFn(`${apiBase}/integrations/lark/entry/resolve`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session}`,
          },
          body: JSON.stringify(entryToken ? { entry: entryToken } : { surface: surfaceToken }),
          signal: resolveController.signal,
        })
      ).then(resolve, () => resolve(null))
    })
  } finally {
    if (resolveTimer !== undefined) clearTimeout(resolveTimer)
  }
  if (!response) return { kind: "error", code: "resolve_failed" }

  if (response.status === 401) {
    // Session rejected server-side (expiry skew, secret rotation) — drop it
    // and restart via login.
    clearLarkWebSession(tokenAdapterId)
    if (!tokenAdapterId) {
      return { kind: "error", code: "resolve_failed" }
    }
    return {
      kind: "login",
      loginUrl: buildLarkLoginUrl(apiBase, tokenAdapterId, options.returnTo),
    }
  }

  const body = (await response.json().catch(() => ({}))) as {
    status?: string
    conversationKey?: string
    sessionId?: string
    requestId?: string
    error?: string
  }

  if (response.status === 403 && body.error === "surface_tenant_mismatch" && tokenAdapterId) {
    clearLarkWebSession()
    return {
      kind: "login",
      loginUrl: buildLarkLoginUrl(apiBase, tokenAdapterId, options.returnTo),
    }
  }

  if (response.status === 200 && body.status === "done" && body.conversationKey) {
    return { kind: "navigate", conversationKey: body.conversationKey, sessionId: body.sessionId }
  }
  if (response.status === 202 && body.requestId) {
    return pollIntent({ ...options, apiBase, fetchFn }, session, body.requestId, tokenAdapterId)
  }
  return deniedCode(response.status, body)
}

async function pollIntent(
  options: ResolveLarkEntryOptions & {
    apiBase: string
    fetchFn: typeof fetch
    requestTimeoutMs?: number
    now?: () => number
  },
  session: string,
  requestId: string,
  adapterId?: string
): Promise<LarkEntryOutcome> {
  const interval = options.pollIntervalMs ?? 1000
  const budget = options.pollBudgetMs ?? 30_000
  const requestTimeout = options.requestTimeoutMs ?? 10_000
  const clock = options.now ?? Date.now
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const deadline = clock() + budget
  const attempts = Math.max(1, Math.floor(budget / interval))
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const remainingBeforeSleep = deadline - clock()
    if (attempt > 0 && remainingBeforeSleep <= 0) break
    await sleep(Math.min(interval, Math.max(0, remainingBeforeSleep)))
    const remaining = deadline - clock()
    if (remaining <= 0 && attempt > 0) break
    const perReqTimeout = Math.max(1, Math.min(requestTimeout, remaining > 0 ? remaining : budget))
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let response: Response | null
    try {
      response = await new Promise<Response | null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort()
          resolve(null)
        }, perReqTimeout)
        Promise.resolve(
          options.fetchFn(
            `${options.apiBase}/integrations/lark/intent/${encodeURIComponent(requestId)}`,
            {
              headers: { Authorization: `Bearer ${session}` },
              signal: controller.signal,
            }
          )
        ).then(resolve, () => resolve(null))
      })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    if (!response) continue
    if (response.status === 401) {
      clearLarkWebSession(adapterId)
      return { kind: "error", code: "session_expired" }
    }
    const body = (await response.json().catch(() => ({}))) as {
      status?: string
      result?: { conversationKey?: string; sessionId?: string }
      error?: string
    }
    if (body.status === "done" && body.result?.conversationKey) {
      return {
        kind: "navigate",
        conversationKey: body.result.conversationKey,
        ...(typeof body.result.sessionId === "string" && body.result.sessionId
          ? { sessionId: body.result.sessionId }
          : {}),
      }
    }
    if (body.status === "error") {
      if (body.error === "session_revoked") clearLarkWebSession(adapterId)
      return mapPollError(body.error)
    }
  }
  return { kind: "error", code: "timeout" }
}
