/**
 * Public IP + geolocation lookup for Settings → Network → Network Details
 * (and ProviderOnboardingBanner).
 *
 * Improvements (N3 / N5):
 *   - Multi-provider fallback chain (`ipinfo.io` → Cloudflare Trace → `ip.sb`)
 *     so rate-limiting (HTTP 429 on shared VPN egress) or regional blocks
 *     recover automatically.
 *   - 60 s TTL in-memory cache + in-flight request deduplication so concurrent
 *     callers (`NetworkIpInfoTab`, `ProviderOnboardingBanner`) never hammer
 *     external services; automatically invalidated when the desktop proxy
 *     policy changes (`NETWORK_PROXY_APPLIED_EVENT`).
 *   - Dual-route comparison (`fetchDualRouteIpInfo`) comparing active proxy
 *     egress against direct egress (via `bypassProxy: true` on Tauri).
 *
 * Still strictly gated by the caller checking `networkProxy.ipLookupEnabled`:
 * this module never fires on its own.
 */

import { loggers } from "@cognia/logging"

import { proxyFetch } from "@/lib/network/proxy-fetch"
import { NETWORK_PROXY_APPLIED_EVENT } from "@/lib/network/proxy-events"

const log = loggers.network

/** Primary JSON endpoint (ipinfo.io). */
export const IP_INFO_URL = "https://ipinfo.io/json"
/** Secondary fallback (Cloudflare trace key=value text). */
export const CLOUDFLARE_TRACE_URL = "https://1.1.1.1/cdn-cgi/trace"
/** Tertiary fallback (ip.sb JSON geoip). */
export const IP_SB_URL = "https://api.ip.sb/geoip"

/** Request timeout — the lookup is a UI affordance, not a hot path. */
const IP_INFO_TIMEOUT_SECS = 15

/** Cache TTL for successful lookups (N3). */
export const IP_INFO_CACHE_TTL_MS = 60_000

export type IpInfoProviderId = "ipinfo.io" | "cloudflare-trace" | "ip.sb"

/** Normalized subset of the public IP + geo payload the UI renders. */
export interface IpInfo {
  ip: string
  hostname?: string
  city?: string
  region?: string
  country?: string
  /** "lat,lng" as returned by the provider. */
  loc?: string
  /** ASN + org, e.g. "AS13335 Cloudflare, Inc.". */
  org?: string
  postal?: string
  timezone?: string
}

export type IpInfoResult =
  | { ok: true; info: IpInfo; provider?: IpInfoProviderId; fetchedAt?: number }
  | { ok: false; error: string; provider?: IpInfoProviderId }

export interface FetchIpInfoOptions {
  /** Force bypass of the 60 s cache. */
  forceRefresh?: boolean
  /** Diagnostic bypass of the active desktop proxy (direct egress check, N5). */
  bypassProxy?: boolean
  /** Only query the primary provider without fallback (useful in narrow tests). */
  disableFallback?: boolean
}

export interface DualRouteIpInfo {
  proxied: IpInfoResult
  direct: IpInfoResult | null
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined
}

/** Coerce an ipinfo.io JSON blob into `IpInfo`. */
export function normalizeIpInfo(raw: unknown): IpInfo | null {
  if (!raw || typeof raw !== "object") return null
  const obj = raw as Record<string, unknown>
  const ip = nonEmptyString(obj.ip)
  if (!ip) return null
  return {
    ip,
    hostname: nonEmptyString(obj.hostname),
    city: nonEmptyString(obj.city),
    region: nonEmptyString(obj.region),
    country: nonEmptyString(obj.country),
    loc: nonEmptyString(obj.loc),
    org: nonEmptyString(obj.org),
    postal: nonEmptyString(obj.postal),
    timezone: nonEmptyString(obj.timezone),
  }
}

/** Parse Cloudflare `/cdn-cgi/trace` `key=value` lines into `IpInfo`. */
export function parseCloudflareTrace(text: string): IpInfo | null {
  const fields = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf("=")
    if (idx <= 0) continue
    fields.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim())
  }
  const ip = nonEmptyString(fields.get("ip"))
  if (!ip) return null
  const loc = nonEmptyString(fields.get("loc"))
  return {
    ip,
    country: loc && loc !== "XX" ? loc : undefined,
  }
}

/** Parse `api.ip.sb/geoip` JSON payload into `IpInfo`. */
export function parseIpSbGeoip(raw: unknown): IpInfo | null {
  if (!raw || typeof raw !== "object") return null
  const obj = raw as Record<string, unknown>
  const ip = nonEmptyString(obj.ip)
  if (!ip) return null
  const asn = typeof obj.asn === "number" ? `AS${obj.asn}` : nonEmptyString(obj.asn)
  const orgName = nonEmptyString(obj.asn_organization) ?? nonEmptyString(obj.organization)
  const org = [asn, orgName].filter(Boolean).join(" ") || undefined
  const lat = typeof obj.latitude === "number" ? obj.latitude : undefined
  const lng = typeof obj.longitude === "number" ? obj.longitude : undefined
  return {
    ip,
    city: nonEmptyString(obj.city),
    region: nonEmptyString(obj.region),
    country: nonEmptyString(obj.country_code) ?? nonEmptyString(obj.country),
    loc: lat !== undefined && lng !== undefined ? `${lat},${lng}` : undefined,
    org,
    postal: nonEmptyString(obj.postal_code),
    timezone: nonEmptyString(obj.timezone),
  }
}

interface ProviderSpec {
  id: IpInfoProviderId
  url: string
  accept: string
  parse: (body: string) => { ok: true; info: IpInfo } | { ok: false; error: string }
}

const PROVIDERS: readonly ProviderSpec[] = [
  {
    id: "ipinfo.io",
    url: IP_INFO_URL,
    accept: "application/json",
    parse(body) {
      let parsed: unknown
      try {
        parsed = JSON.parse(body)
      } catch {
        return { ok: false, error: "invalid JSON response" }
      }
      const info = normalizeIpInfo(parsed)
      return info ? { ok: true, info } : { ok: false, error: "no IP in response" }
    },
  },
  {
    id: "cloudflare-trace",
    url: CLOUDFLARE_TRACE_URL,
    accept: "text/plain",
    parse(body) {
      const info = parseCloudflareTrace(body)
      return info ? { ok: true, info } : { ok: false, error: "no IP in response" }
    },
  },
  {
    id: "ip.sb",
    url: IP_SB_URL,
    accept: "application/json",
    parse(body) {
      let parsed: unknown
      try {
        parsed = JSON.parse(body)
      } catch {
        return { ok: false, error: "invalid JSON response" }
      }
      const info = parseIpSbGeoip(parsed)
      return info ? { ok: true, info } : { ok: false, error: "no IP in response" }
    },
  },
]

interface CacheEntry {
  result: Extract<IpInfoResult, { ok: true }>
  expiresAt: number
}

const cache = new Map<string, CacheEntry>()
const inFlight = new Map<string, Promise<IpInfoResult>>()
let cacheEpoch = 0

let listenerAttached = false
function ensureProxyInvalidationListener(): void {
  if (listenerAttached || typeof window === "undefined") return
  listenerAttached = true
  window.addEventListener(NETWORK_PROXY_APPLIED_EVENT, () => {
    cacheEpoch += 1
    cache.clear()
    inFlight.clear()
  })
}

/** Clear cached IP responses — used when proxy settings change and in tests. */
export function resetIpInfoCache(): void {
  cacheEpoch += 1
  cache.clear()
  inFlight.clear()
}

async function queryProvider(provider: ProviderSpec, bypassProxy: boolean): Promise<IpInfoResult> {
  try {
    const res = await proxyFetch(provider.url, {
      headers: { Accept: provider.accept },
      timeout: IP_INFO_TIMEOUT_SECS * 1000,
      ...(bypassProxy ? { bypassProxy: true } : {}),
    })
    const status = res.status
    const body = await res.text()
    if (status < 200 || status >= 300) {
      return { ok: false, error: `HTTP ${status}`, provider: provider.id }
    }
    const parsed = provider.parse(body)
    if (!parsed.ok) {
      return { ok: false, error: parsed.error, provider: provider.id }
    }
    return {
      ok: true,
      info: parsed.info,
      provider: provider.id,
      fetchedAt: Date.now(),
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.warn(`fetchIpInfo (${provider.id}) failed: ${message}`)
    return { ok: false, error: message, provider: provider.id }
  }
}

/**
 * Fetch the current public IP + geo info with multi-provider fallback,
 * 60 s TTL caching, and in-flight deduplication (N3).
 *
 * Never throws — failures resolve to `{ ok: false, error }`.
 */
export async function fetchIpInfo(options: FetchIpInfoOptions = {}): Promise<IpInfoResult> {
  ensureProxyInvalidationListener()
  const bypassProxy = options.bypassProxy === true
  const key = bypassProxy ? "direct" : "proxied"

  if (!options.forceRefresh) {
    const cached = cache.get(key)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.result
    }
    const pending = inFlight.get(key)
    if (pending) return pending
  }

  const requestEpoch = cacheEpoch
  const providers = options.disableFallback ? [PROVIDERS[0]] : PROVIDERS
  const task = (async (): Promise<IpInfoResult> => {
    let firstError: IpInfoResult | null = null
    for (const provider of providers) {
      const outcome = await queryProvider(provider, bypassProxy)
      if (outcome.ok) {
        if (requestEpoch === cacheEpoch) {
          cache.set(key, { result: outcome, expiresAt: Date.now() + IP_INFO_CACHE_TTL_MS })
        }
        return outcome
      }
      if (!firstError) firstError = outcome
    }
    return firstError ?? { ok: false, error: "all IP providers failed" }
  })()

  if (!options.forceRefresh) {
    inFlight.set(key, task)
  }
  try {
    return await task
  } finally {
    if (inFlight.get(key) === task) {
      inFlight.delete(key)
    }
  }
}

/**
 * Compare active egress IP against direct (proxy-bypassed) egress IP (N5).
 * When `includeDirect` is false (e.g., proxy mode is Off or running in a
 * browser where the app cannot bypass the browser's own proxy), `direct` is
 * omitted (`null`).
 */
export async function fetchDualRouteIpInfo(options: {
  includeDirect: boolean
  forceRefresh?: boolean
}): Promise<DualRouteIpInfo> {
  const [proxied, direct] = await Promise.all([
    fetchIpInfo({ forceRefresh: options.forceRefresh }),
    options.includeDirect
      ? fetchIpInfo({ bypassProxy: true, forceRefresh: options.forceRefresh })
      : Promise.resolve(null),
  ])
  return { proxied, direct }
}
