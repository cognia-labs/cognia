/**
 * Browser-side Lark web session handling (plan 2026-07-24 P3.1).
 *
 * The SSO callback delivers the 8-hour session JWT in the URL FRAGMENT
 * (`#lark_session=…`) so it never reaches server logs or Referer headers.
 * This module captures it into sessionStorage (tab-scoped, dies with the
 * tab), strips the fragment, and exposes typed readers. The browser never
 * holds anything else — no app secret, no bot token, no device JWT.
 */

import { decodeJwtPayload } from "@/lib/security/jwt-payload"

export const LARK_WEB_SESSION_STORAGE_KEY = "cognia-lark-web-session-v1"
const LARK_WEB_SESSION_MAP_KEY = "cognia-lark-web-sessions-by-adapter-v1"

const FRAGMENT_PARAM = "lark_session"

/**
 * In-memory fallback used ONLY when `window.sessionStorage` is blocked or throws
 * (e.g. restricted WebViews, F12). Cleared by `clearLarkWebSession()`.
 */
let fallbackSessionToken: string | null = null
const fallbackSessionsByAdapter = new Map<string, string>()

/**
 * Unverified base64url payload decode — claim EXTRACTION only, never trust.
 * Re-exported so this module keeps its name at every call site while there is
 * exactly one implementation, in `lib/security/jwt-payload.ts`.
 */
export { decodeJwtPayload }

function isTokenLive(token: string | null | undefined, now: number): token is string {
  if (!token) return false
  const payload = decodeJwtPayload(token)
  const exp = typeof payload?.exp === "number" ? payload.exp : 0
  return exp * 1000 > now
}

function tokenAdapterId(token: string): string | undefined {
  const value = decodeJwtPayload(token)?.adapter_id
  return typeof value === "string" && value ? value : undefined
}

function readStoredMap(): Record<string, string> {
  try {
    const raw = window.sessionStorage.getItem(LARK_WEB_SESSION_MAP_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    return parsed as Record<string, string>
  } catch {
    return {}
  }
}

/**
 * Capture a session token from `location.hash`, persist it, and strip the
 * fragment from the address bar. Returns the captured token, if any.
 */
export function captureLarkSessionFromLocation(): string | null {
  if (typeof window === "undefined") return null
  const hash = window.location.hash.replace(/^#/, "")
  if (!hash) return null
  const params = new URLSearchParams(hash)
  const token = params.get(FRAGMENT_PARAM)
  if (!token) return null
  const adapterId = tokenAdapterId(token)
  let stored = false
  try {
    window.sessionStorage.setItem(LARK_WEB_SESSION_STORAGE_KEY, token)
    if (adapterId) {
      const map = readStoredMap()
      map[adapterId] = token
      window.sessionStorage.setItem(LARK_WEB_SESSION_MAP_KEY, JSON.stringify(map))
    }
    stored = true
  } catch {
    // Storage unavailable (private-mode / restricted WebView, F12) — keep an
    // in-memory fallback so stripping the fragment does not trigger an SSO loop.
    fallbackSessionToken = token
    if (adapterId) fallbackSessionsByAdapter.set(adapterId, token)
  }
  if (stored) {
    fallbackSessionToken = null
    if (adapterId) fallbackSessionsByAdapter.delete(adapterId)
  }
  params.delete(FRAGMENT_PARAM)
  const remainder = params.toString()
  const url = window.location.pathname + window.location.search + (remainder ? `#${remainder}` : "")
  window.history.replaceState(null, "", url)
  return token
}

/**
 * Stored session token, dropped when its `exp` claim has passed.
 * When `expectedAdapterId` is supplied, resolves the matching adapter's session
 * (from primary storage, per-adapter storage, or the restricted-WebView memory
 * fallback) and returns `null` if no matching session exists (F12).
 */
export function getLarkWebSession(now = Date.now(), expectedAdapterId?: string): string | null {
  if (typeof window === "undefined") return null
  let primary: string | null = null
  let storageFailed = false
  try {
    primary = window.sessionStorage.getItem(LARK_WEB_SESSION_STORAGE_KEY)
  } catch {
    storageFailed = true
  }

  if (expectedAdapterId) {
    if (isTokenLive(primary, now) && tokenAdapterId(primary) === expectedAdapterId) {
      return primary
    }
    if (!storageFailed) {
      const fromMap = readStoredMap()[expectedAdapterId]
      if (isTokenLive(fromMap, now) && tokenAdapterId(fromMap) === expectedAdapterId) {
        return fromMap
      }
    }
    const fromMemoryMap = fallbackSessionsByAdapter.get(expectedAdapterId)
    if (isTokenLive(fromMemoryMap, now) && tokenAdapterId(fromMemoryMap) === expectedAdapterId) {
      return fromMemoryMap
    }
    if (
      isTokenLive(fallbackSessionToken, now) &&
      tokenAdapterId(fallbackSessionToken) === expectedAdapterId
    ) {
      return fallbackSessionToken
    }
    return null
  }

  const candidate = primary ?? fallbackSessionToken
  if (!candidate) return null
  if (!isTokenLive(candidate, now)) {
    clearLarkWebSession()
    return null
  }
  return candidate
}

export function clearLarkWebSession(adapterId?: string): void {
  if (adapterId) {
    fallbackSessionsByAdapter.delete(adapterId)
    if (
      fallbackSessionToken &&
      (!tokenAdapterId(fallbackSessionToken) || tokenAdapterId(fallbackSessionToken) === adapterId)
    ) {
      fallbackSessionToken = null
    }
    try {
      const primary = window.sessionStorage.getItem(LARK_WEB_SESSION_STORAGE_KEY)
      if (primary && (!tokenAdapterId(primary) || tokenAdapterId(primary) === adapterId)) {
        window.sessionStorage.removeItem(LARK_WEB_SESSION_STORAGE_KEY)
      }
      const map = readStoredMap()
      if (adapterId in map) {
        delete map[adapterId]
        window.sessionStorage.setItem(LARK_WEB_SESSION_MAP_KEY, JSON.stringify(map))
      }
    } catch {
      // ignore
    }
    return
  }
  fallbackSessionToken = null
  fallbackSessionsByAdapter.clear()
  try {
    window.sessionStorage.removeItem(LARK_WEB_SESSION_STORAGE_KEY)
    window.sessionStorage.removeItem(LARK_WEB_SESSION_MAP_KEY)
  } catch {
    // ignore
  }
}

/** Login URL on the companion origin, bouncing back to `returnTo`. */
export function buildLarkLoginUrl(apiBase: string, adapterId: string, returnTo: string): string {
  const params = new URLSearchParams({ adapter_id: adapterId, return_to: returnTo })
  return `${apiBase}/integrations/lark/web/login?${params.toString()}`
}
