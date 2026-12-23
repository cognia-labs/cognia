/**
 * Public IP + geolocation lookup for Settings → Network → Network Details, the
 * mobile Network page and the provider onboarding banner.
 *
 *   - Providers are asked one after another (`ipinfo.io` → Cloudflare Trace →
 *     `ip.sb`), so rate limiting or a regional block recovers without showing
 *     the address to all three at once.
 *   - A lookup belongs to the callers waiting for it and to the network it was
 *     started on: it ends, fallbacks included, when the last of them leaves or
 *     when the proxy configuration or the connection changes.
 *   - Answers are kept for 60 s per route. Only the newest lookup of a route
 *     writes that cache.
 *   - The lookup follows the active proxy. `bypassProxy` goes around it (Tauri
 *     only) and shows the provider this machine's own address, so callers send
 *     it only when the user asked for the comparison.
 *
 * Gated by the caller checking `networkProxy.ipLookupEnabled`: this module
 * never fires on its own.
 */

import { loggers } from "@cognia/logging"

import { onNetworkPathChange } from "@/lib/network/proxy-events"
import { proxyFetch } from "@/lib/network/proxy-fetch"

const log = loggers.network

/** Primary JSON endpoint (ipinfo.io). */
export const IP_INFO_URL = "https://ipinfo.io/json"
/** Secondary fallback (Cloudflare trace key=value text). */
export const CLOUDFLARE_TRACE_URL = "https://1.1.1.1/cdn-cgi/trace"
/** Tertiary fallback (ip.sb JSON geoip). */
export const IP_SB_URL = "https://api.ip.sb/geoip"

/** How long one provider may take before the next is asked. */
export const IP_INFO_PROVIDER_TIMEOUT_MS = 8_000
/** How long a whole lookup may take, fallbacks included. */
export const IP_INFO_LOOKUP_TIMEOUT_MS = 15_000
/** Every provider answers in a few hundred bytes. */
const IP_INFO_MAX_BYTES = 64 * 1024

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
  /** Ask again even when a fresh answer is cached. */
  forceRefresh?: boolean
  /** Go around the active desktop proxy (direct egress check, N5). */
  bypassProxy?: boolean
  /** Leaves the lookup. One nobody waits for any more is cancelled. */
  signal?: AbortSignal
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

type Route = "active" | "direct"

interface Lookup {
  result: Promise<IpInfoResult>
  abort: AbortController
  callers: number
}

const cache = new Map<Route, { result: Extract<IpInfoResult, { ok: true }>; expiresAt: number }>()
/** The newest lookup of each route, while it runs. */
const newest = new Map<Route, Lookup>()
/** Every lookup still running, including ones a forced refresh has replaced. */
const running = new Set<Lookup>()
const listeners = new Set<() => void>()

let watching = false
function watchForChanges(): void {
  if (watching || typeof window === "undefined") return
  watching = true
  onNetworkPathChange(resetIpInfoCache)
}

/**
 * Forget the answers and end the running lookups: they are about a route this
 * machine no longer uses. Runs when the proxy policy or the network changes.
 */
export function resetIpInfoCache(): void {
  cache.clear()
  newest.clear()
  for (const lookup of running) lookup.abort.abort(new Error("the network changed"))
  for (const listener of [...listeners]) listener()
}

/** Told when earlier answers no longer describe this machine's network. */
export function onIpInfoReset(listener: () => void): () => void {
  watchForChanges()
  listeners.add(listener)
  return () => listeners.delete(listener)
}

async function queryProvider(
  provider: ProviderSpec,
  route: Route,
  lifetime: AbortSignal
): Promise<IpInfoResult> {
  try {
    const res = await proxyFetch(provider.url, {
      headers: { Accept: provider.accept },
      // With a byte limit the transport reads the body itself, so the timeout
      // covers it in a browser too.
      timeout: IP_INFO_PROVIDER_TIMEOUT_MS,
      maxResponseBytes: IP_INFO_MAX_BYTES,
      signal: lifetime,
      ...(route === "direct" ? { bypassProxy: true } : {}),
    })
    const body = await res.text()
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, error: `HTTP ${res.status}`, provider: provider.id }
    }
    const parsed = provider.parse(body)
    if (!parsed.ok) return { ok: false, error: parsed.error, provider: provider.id }
    return { ok: true, info: parsed.info, provider: provider.id, fetchedAt: Date.now() }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (!lifetime.aborted) log.warn(`fetchIpInfo (${provider.id}) failed: ${message}`)
    return { ok: false, error: message, provider: provider.id }
  }
}

async function queryProviders(route: Route, lifetime: AbortSignal): Promise<IpInfoResult> {
  let failure: IpInfoResult | null = null
  for (const provider of PROVIDERS) {
    const outcome = await queryProvider(provider, route, lifetime)
    if (outcome.ok) return outcome
    failure ??= outcome
    if (lifetime.aborted) break
  }
  return failure ?? { ok: false, error: "all IP providers failed" }
}

function startLookup(route: Route): Lookup {
  const abort = new AbortController()
  const deadline = setTimeout(
    () => abort.abort(new Error("the lookup timed out")),
    IP_INFO_LOOKUP_TIMEOUT_MS
  )
  const lookup: Lookup = {
    abort,
    callers: 0,
    result: queryProviders(route, abort.signal).then((result) => {
      clearTimeout(deadline)
      running.delete(lookup)
      if (newest.get(route) === lookup) {
        newest.delete(route)
        if (result.ok) cache.set(route, { result, expiresAt: Date.now() + IP_INFO_CACHE_TTL_MS })
      }
      return result
    }),
  }
  running.add(lookup)
  newest.set(route, lookup)
  return lookup
}

/**
 * Fetch the current public IP + geo info. Never throws: failures, and a lookup
 * that was cancelled, resolve to `{ ok: false, error }`.
 */
export async function fetchIpInfo(options: FetchIpInfoOptions = {}): Promise<IpInfoResult> {
  const { forceRefresh, bypassProxy, signal } = options
  watchForChanges()
  if (signal?.aborted) return { ok: false, error: "cancelled" }
  const route: Route = bypassProxy ? "direct" : "active"
  if (!forceRefresh) {
    const cached = cache.get(route)
    if (cached && cached.expiresAt > Date.now()) return cached.result
  }

  const lookup = (forceRefresh ? undefined : newest.get(route)) ?? startLookup(route)
  lookup.callers += 1
  const leave = () => {
    lookup.callers -= 1
    if (lookup.callers > 0) return
    if (newest.get(route) === lookup) newest.delete(route)
    lookup.abort.abort(signal?.reason)
  }
  signal?.addEventListener("abort", leave, { once: true })
  try {
    return await lookup.result
  } finally {
    signal?.removeEventListener("abort", leave)
  }
}
