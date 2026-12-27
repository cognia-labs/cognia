/**
 * Pure helpers around `NetworkProxySettings`. Used by both the renderer
 * (`createProxyFetch`, settings UI) and any Node-side code that needs to
 * shape the same config into env vars.
 *
 * Stays in `lib/network/` next to `proxy-fetch.ts` so the entire proxy
 * surface is co-located. Tests live next to this file.
 */

import {
  importBypassEntries as translateBypassEntries,
  isIpv6,
  stripBrackets,
  validateProxyPort,
  type BypassReading,
  type ImportedBypassEntries,
} from "@cognia/network-guard/proxy-bypass"

import type { NetworkProxySettings, SystemProxySource } from "@/types/network/proxy"

export {
  normalizeProxyHostForMatch,
  shouldBypass,
  validateProxyPort,
} from "@cognia/network-guard/proxy-bypass"

/**
 * Why a proxy host was refused. Distinct cases because the settings UI can
 * only say something useful ("drop the `http://`", "the port goes in its own
 * field") if it knows which mistake was made.
 */
export type ProxyHostRejection =
  "empty" | "scheme" | "userinfo" | "path" | "port-in-host" | "illegal-character" | "malformed"

export type ProxyHostValidation =
  { ok: true; host: string } | { ok: false; reason: ProxyHostRejection }

/** Characters a host may contain. Everything else is refused up front. */
const HOST_CHARSET = /^[A-Za-z0-9._\-:[\]]+$/

/**
 * Validate a proxy host as the user typed it.
 *
 * A host field that accepts anything is not a convenience — `http://proxy`
 * becomes `http://http://proxy:8080`, `user:pw@proxy` puts credentials in a
 * URL the renderer is never allowed to build, and `proxy:8080` silently
 * produces a double port. Each of those used to be accepted and fail later
 * as an opaque connection error.
 *
 * Refusing control and non-DNS bytes also closes the parser/resolver
 * differential class: the string validated here is the string that gets
 * dialled, so an embedded NUL or CR cannot make the two disagree.
 *
 * Returns the trimmed host on success. IPv6 is accepted bare or bracketed and
 * normalized to bare — the native `proxy_config::authority` adds the brackets
 * back where a URL needs them.
 */
export function validateProxyHost(raw: string): ProxyHostValidation {
  const host = raw.trim()
  if (host.length === 0) return { ok: false, reason: "empty" }
  if (host.includes("://")) return { ok: false, reason: "scheme" }
  if (host.includes("@")) return { ok: false, reason: "userinfo" }
  if (host.includes("/") || host.includes("?") || host.includes("#")) {
    return { ok: false, reason: "path" }
  }
  if (!HOST_CHARSET.test(host)) return { ok: false, reason: "illegal-character" }

  const bare = stripBrackets(host)
  if (host.startsWith("[")) {
    // A bracketed host is an IPv6 literal by definition; anything else in
    // brackets is malformed rather than a hostname that happens to have them.
    if (!host.endsWith("]") || !isIpv6(bare)) return { ok: false, reason: "malformed" }
    return { ok: true, host: bare }
  }
  if (host.includes(":")) {
    // Either a bare IPv6 literal or — far more likely — someone pasted
    // `proxy.corp:8080` into a field that already has a port of its own.
    return isIpv6(host) ? { ok: true, host } : { ok: false, reason: "port-in-host" }
  }
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
    return { ok: false, reason: "malformed" }
  }
  return { ok: true, host }
}

/** True when the user has enabled a proxy AND filled in a valid host + port. */
export function isProxyActive(cfg?: NetworkProxySettings | null): cfg is NetworkProxySettings {
  if (!cfg) return false
  if (cfg.mode === "off") return false
  return validateProxyHost(cfg.host).ok && validateProxyPort(cfg.port)
}

const BYPASS_READINGS: Partial<Record<SystemProxySource, BypassReading>> = {
  "linux-gsettings": "glib",
  env: "no-proxy",
}

/** Bypass rules found in `source`, or typed by the user, as entries of the app's own list. */
export function importBypassEntries(
  raw: readonly string[],
  source?: SystemProxySource
): ImportedBypassEntries {
  return translateBypassEntries(raw, source && BYPASS_READINGS[source])
}

/** Redact proxy URL userinfo before it reaches logs, IPC, or diagnostic UI. */
export function redactProxyUrl(value: string): string {
  try {
    const parsed = new URL(value)
    parsed.username = ""
    parsed.password = ""
    return parsed.toString()
  } catch {
    return "<invalid-proxy-url>"
  }
}
