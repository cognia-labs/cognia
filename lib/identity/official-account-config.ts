/**
 * Runtime discovery of an official Cognia account deployment's enabled social
 * sign-in providers, deletion cooling-off window and recovery-passkey support
 * (`GET /api/account/config`), plus the request helper every
 * `/api/account/*` client in this directory shares.
 *
 * Separate from `official-deployment.ts` so synchronous callers keep reading
 * static build configuration without network side effects, while sign-in and
 * account-management screens can reflect live server configuration
 * with graceful fallback when offline or speaking to an older issuer.
 */

import { createPlatformFetch } from "@/lib/network/platform-fetch"

import {
  OFFICIAL_SOCIAL_PROVIDERS,
  type OfficialDeployment,
  type OfficialSocialProvider,
} from "./official-deployment"

export interface OfficialAccountRuntimeConfig {
  providers: OfficialSocialProvider[]
  coolingOffDays?: number
  /** Parsed as `true` only when the issuer advertises `passkeyRecovery: true`. */
  passkeyRecovery?: boolean
}

export interface FetchOfficialAccountConfigDeps {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  /** Bypass the per-issuer in-memory cache. */
  forceRefresh?: boolean
  timeoutMs?: number
}

/** How long an `/api/account/*` request may take before it counts as unanswered. */
export const ACCOUNT_SERVICE_TIMEOUT_MS = 20_000

/**
 * The account service gave no HTTP answer: the request failed in transit
 * (`network`, a browser `TypeError` or a native transport error) or ran past
 * its deadline (`timeout`). Whether a write took effect is then unknown.
 */
export class AccountServiceUnreachable extends Error {
  constructor(
    readonly reason: "network" | "timeout",
    options?: { cause?: unknown }
  ) {
    super(
      reason === "timeout"
        ? "the account service did not answer in time"
        : "the account service could not be reached",
      options
    )
    this.name = "AccountServiceUnreachable"
  }
}

export interface AccountServiceRequestDeps {
  fetchImpl?: typeof fetch
  /** The caller's own cancellation; its reason is rethrown as is. */
  signal?: AbortSignal
  timeoutMs?: number
}

export interface AccountServiceAnswer {
  status: number
  ok: boolean
  /** The JSON body, or `null` when there was none or it was not JSON. */
  body: unknown
}

/**
 * One request to an `/api/account/*` endpoint, bounded by a deadline that
 * covers both the headers and the body. Resolves with whatever HTTP answer
 * arrived; rejects with the caller's abort reason when the caller aborted, and
 * with {@link AccountServiceUnreachable} when no answer came. Never retries:
 * callers decide what an unanswered write means.
 */
export async function callAccountService(
  url: string,
  init: Omit<RequestInit, "signal">,
  deps: AccountServiceRequestDeps = {}
): Promise<AccountServiceAnswer> {
  const callerSignal = deps.signal
  callerSignal?.throwIfAborted()
  const fetchImpl = deps.fetchImpl ?? (createPlatformFetch() as unknown as typeof fetch)
  const controller = new AbortController()
  let timedOut = false
  let settle!: (reason: unknown) => void
  // Settles the race even against a transport that ignores its signal.
  const stopped = new Promise<never>((_, reject) => {
    settle = reject
  })
  stopped.catch(() => undefined)
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason)
    settle(callerSignal?.reason)
  }
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    const reason = new AccountServiceUnreachable("timeout")
    controller.abort(reason)
    settle(reason)
  }, deps.timeoutMs ?? ACCOUNT_SERVICE_TIMEOUT_MS)
  try {
    return await Promise.race([
      (async () => {
        const response = await fetchImpl(url, { ...init, signal: controller.signal })
        const text = await response.text()
        let body: unknown = null
        try {
          body = text ? JSON.parse(text) : null
        } catch {
          body = null
        }
        return { status: response.status, ok: response.ok, body }
      })(),
      stopped,
    ])
  } catch (cause) {
    if (callerSignal?.aborted) throw callerSignal.reason
    if (timedOut) throw new AccountServiceUnreachable("timeout", { cause })
    throw new AccountServiceUnreachable("network", { cause })
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener("abort", onCallerAbort)
  }
}

const KNOWN_OFFICIAL_PROVIDERS = new Set<string>(OFFICIAL_SOCIAL_PROVIDERS)
const CONFIG_TTL_MS = 5 * 60_000
const configCache = new Map<string, { config: OfficialAccountRuntimeConfig; expiresAt: number }>()

export function accountConfigUrl(issuer: string): string {
  return new URL("/api/account/config", issuer).href
}

export function resetOfficialAccountConfigCache(): void {
  configCache.clear()
}

/**
 * A cooling-off window the person can confirm: a whole, positive number of
 * days. Anything else (a fraction, zero, a string) is unknown, because the
 * service compares the confirmed number exactly.
 */
export function positiveWholeDays(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

function parseRuntimeConfig(body: unknown): OfficialAccountRuntimeConfig | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  const record = body as Record<string, unknown>
  if (!Array.isArray(record.providers)) return null
  const providers: OfficialSocialProvider[] = []
  for (const item of record.providers) {
    if (typeof item === "string" && KNOWN_OFFICIAL_PROVIDERS.has(item)) {
      const provider = item as OfficialSocialProvider
      if (!providers.includes(provider)) providers.push(provider)
    }
  }
  const coolingOffDays = positiveWholeDays(record.coolingOffDays)
  return {
    providers,
    ...(coolingOffDays !== undefined ? { coolingOffDays } : {}),
    ...(record.passkeyRecovery === true ? { passkeyRecovery: true } : {}),
  }
}

/**
 * Fetch live provider availability and cooling-off policy for an official
 * deployment. Returns `null` when unreachable or unsupported so the UI keeps
 * its static fallback rather than blocking sign-in.
 */
export async function fetchOfficialAccountConfig(
  deployment: Pick<OfficialDeployment, "issuer">,
  deps: FetchOfficialAccountConfigDeps = {}
): Promise<OfficialAccountRuntimeConfig | null> {
  if (!deps.forceRefresh) {
    const cached = configCache.get(deployment.issuer)
    if (cached && cached.expiresAt > Date.now()) return cached.config
  }
  try {
    const answer = await callAccountService(
      accountConfigUrl(deployment.issuer),
      { method: "GET", headers: { accept: "application/json" } },
      deps
    )
    if (!answer.ok) return null
    const parsed = parseRuntimeConfig(answer.body)
    if (parsed)
      configCache.set(deployment.issuer, { config: parsed, expiresAt: Date.now() + CONFIG_TTL_MS })
    return parsed
  } catch {
    return null
  }
}

/**
 * What the account screens may say about recovery passkeys:
 *
 * - `available`: the live config advertises `passkeyRecovery: true`;
 * - `not-offered`: the config was read and does not advertise it (missing or
 *   `false`);
 * - `unknown`: the config could not be read (`null`), so nothing is promised.
 */
export type PasskeyRecoveryAvailability = "available" | "not-offered" | "unknown"

export function passkeyRecoveryAvailability(
  config: OfficialAccountRuntimeConfig | null
): PasskeyRecoveryAvailability {
  if (!config) return "unknown"
  return config.passkeyRecovery === true ? "available" : "not-offered"
}
