import {
  EXTERNAL_URL_SCHEME_RE,
  FORBIDDEN_EXTERNAL_URL_SCHEMES,
} from "@cognia/plugin-contract/lib/plugin/core/validation"
import { open as openInAppBrowser } from "@/lib/capacitor/browser"
import { isCapacitor, isTauri } from "@/lib/platform/detect"
import { PLUGIN_GATEWAY_CLIENT_VERSION } from "@cognia/plugin-contract/contracts/generated"
import { openExternal } from "@/lib/tauri/opener"
import { getActiveRemoteTransport } from "@/lib/tauri/transport-routing"

const MAX_EXTERNAL_URL_LENGTH = 4096

export { FORBIDDEN_EXTERNAL_URL_SCHEMES }

export class ExternalUrlBlockedError extends Error {
  constructor(
    readonly code: "invalid-url" | "scheme-not-allowed" | "credentials-not-allowed",
    message: string
  ) {
    super(message)
    this.name = "ExternalUrlBlockedError"
  }
}

export function normalizeAllowedExternalSchemes(
  schemes: readonly string[] | undefined
): ReadonlySet<string> {
  const allowed = new Set<string>(["https"])
  if (!Array.isArray(schemes)) return allowed
  for (const raw of schemes) {
    if (typeof raw !== "string") continue
    const scheme = raw.trim().replace(/:$/, "").toLowerCase()
    if (!EXTERNAL_URL_SCHEME_RE.test(scheme)) continue
    if (FORBIDDEN_EXTERNAL_URL_SCHEMES.has(scheme)) continue
    allowed.add(scheme)
  }
  return allowed
}

/**
 * Validate a plugin-supplied external URL before handing it to the OS / browser.
 * Allows `https://` by default plus any non-dangerous custom scheme declared in
 * `manifest.allowedExternalSchemes` (for example `feishu` or `lark`).
 */
export function validatePluginExternalUrl(
  rawUrl: string,
  declaredSchemes?: readonly string[]
): URL {
  if (typeof rawUrl !== "string") {
    throw new ExternalUrlBlockedError("invalid-url", "External URL must be a string")
  }
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > MAX_EXTERNAL_URL_LENGTH) {
    throw new ExternalUrlBlockedError(
      "invalid-url",
      `External URL must be non-empty and at most ${MAX_EXTERNAL_URL_LENGTH} characters`
    )
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ExternalUrlBlockedError(
      "invalid-url",
      "External URL must not contain control characters"
    )
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ExternalUrlBlockedError("invalid-url", "External URL is malformed")
  }
  if (parsed.username || parsed.password) {
    throw new ExternalUrlBlockedError(
      "credentials-not-allowed",
      "External URL must not contain embedded credentials"
    )
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase()
  const allowed = normalizeAllowedExternalSchemes(declaredSchemes)
  if (!allowed.has(scheme)) {
    throw new ExternalUrlBlockedError(
      "scheme-not-allowed",
      `External URL scheme "${scheme}:" is not allowed`
    )
  }
  if (scheme === "https" && !parsed.hostname) {
    throw new ExternalUrlBlockedError("invalid-url", "HTTPS external URL requires a hostname")
  }
  return parsed
}

type PluginOpenExternalUrlResponse = {
  success?: boolean
  data?: { opened?: boolean }
  error?: { code?: string; message?: string }
}

async function invokeLocalTauriOpenExternalUrl(
  pluginId: string,
  url: string,
  allowedSchemes?: readonly string[]
): Promise<boolean> {
  const makeRequestId = () =>
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `req-${Date.now()}-${Math.random().toString(16).slice(2)}`

  // When attached to a remote headless Host, authorize the plugin's live status
  // and declared schemes against the remote Host first; only open locally on
  // the desktop shell when the headless Host validates and returns NOT_SUPPORTED.
  const remoteTransport = getActiveRemoteTransport()
  let remoteHostAllowedSchemes: string[] | undefined
  if (remoteTransport) {
    const remoteResponse = await remoteTransport.call<PluginOpenExternalUrlResponse>(
      "plugin_api_invoke",
      {
        request: {
          sdkVersion: PLUGIN_GATEWAY_CLIENT_VERSION,
          pluginId,
          requestId: makeRequestId(),
          api: "ui:openExternalUrl",
          payload: { url },
        },
      }
    )
    if (remoteResponse?.success !== false) {
      return remoteResponse?.data?.opened !== false
    }
    if (remoteResponse.error?.code !== "NOT_SUPPORTED") {
      throw new Error(
        remoteResponse.error?.message ?? "Remote host denied external URL open request"
      )
    }
    remoteHostAllowedSchemes = [...normalizeAllowedExternalSchemes(allowedSchemes)]
  }

  // Target the LOCAL Tauri desktop shell via `@tauri-apps/api/core` so custom
  // app schemes launch on the user's desktop even when attached to a headless
  // remote Host (F2-3).
  const { invoke } = await import("@tauri-apps/api/core")
  const response = await invoke<PluginOpenExternalUrlResponse>("plugin_api_invoke", {
    request: {
      sdkVersion: PLUGIN_GATEWAY_CLIENT_VERSION,
      pluginId,
      requestId: makeRequestId(),
      api: "ui:openExternalUrl",
      payload: remoteHostAllowedSchemes ? { url, remoteHostAllowedSchemes } : { url },
    },
  })
  if (response?.success === false) {
    throw new Error(response.error?.message ?? "Failed to open external URL on desktop host")
  }
  return response?.data?.opened !== false
}

/**
 * Open a validated external URL through the Host's cross-shell opener:
 * - Tauri: `https://` uses local `plugin-opener` (`openExternal`); declared
 *   custom app schemes invoke the local desktop `ui:openExternalUrl` handler so
 *   `src-tauri/capabilities/default.json` stays narrow and detached remote UI
 *   still opens locally.
 * - Capacitor: `https://` uses `@capacitor/browser`; custom schemes return
 *   `false` (because SFSafariViewController / CustomTabs reject non-HTTP(S))
 *   so plugins cleanly surface a copy-link fallback instead of silently failing.
 * - Web: opens a new tab with `noopener,noreferrer`.
 * - Headless / CLI (no desktop/mobile/browser shell): returns `false`.
 */
export async function openPluginExternalUrl(
  rawUrl: string,
  options: {
    pluginId?: string
    allowedSchemes?: readonly string[]
    opener?: (url: string) => Promise<boolean | void>
  } = {}
): Promise<boolean> {
  const parsed = validatePluginExternalUrl(rawUrl, options.allowedSchemes)
  if (options.opener) {
    const opened = await options.opener(parsed.href)
    return opened !== false
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase()
  if (isTauri()) {
    if (scheme === "https") {
      await openExternal(parsed.href)
      return true
    }
    if (!options.pluginId) return false
    return invokeLocalTauriOpenExternalUrl(options.pluginId, parsed.href, options.allowedSchemes)
  }
  if (isCapacitor()) {
    if (scheme !== "https") {
      return false
    }
    const out = await openInAppBrowser({ url: parsed.href })
    return out.kind === "ok"
  }
  if (typeof window !== "undefined" && typeof window.open === "function") {
    // Per the HTML spec, `window.open(..., "noopener,noreferrer")` returns `null`
    // even when navigation succeeds; returning `true` confirms dispatch.
    window.open(parsed.href, "_blank", "noopener,noreferrer")
    return true
  }
  return false
}
