"use client"

/**
 * Network proxy store helpers over `useSettingsStore`'s `networkProxy` field.
 * There is no separate persistent store: the source of truth is the singleton
 * `AppSettings` row in Dexie.
 *
 * - `useNetworkProxy` / `getNetworkProxy` read the typed settings (with
 *   defaults) for the settings UI.
 * - `saveNetworkProxy(change)` is how the settings UI and detection write them.
 * - `applyProxyToRust(cfg)` pushes the latest config into the Rust
 *   `proxy_config` module via the `proxy_apply` Tauri command. Rust is the only
 *   routing authority: the renderer never derives a proxy URL or a route.
 * - `getProxyRuntimeStatus()` reads the sanitized native state back, including
 *   the policy revision and which long-lived processes still carry an older one.
 */

import { invoke } from "@tauri-apps/api/core"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { isTauri } from "@/lib/tauri"
import { isMainAppWindow } from "@/lib/platform/window-role"
import { isProxyActive, normalizeProxyHostForMatch } from "@/lib/network/proxy-config"
import { notifyNetworkProxyApplied, notifyNetworkProxyRefused } from "@/lib/network/proxy-events"
import {
  applyProxyPasswordMutation,
  type ProxyPasswordMutation,
} from "@/lib/network/proxy-credentials"
import { loggers } from "@cognia/logging"
import {
  DEFAULT_NETWORK_PROXY_SETTINGS,
  type ExtendedProxyCandidate,
  type NetworkProxySettings,
  type ProxyActiveStatus,
} from "@/types/network/proxy"

const log = loggers.network

// ---------------------------------------------------------------------------
// React hook + helpers consumed by the settings UI.
// ---------------------------------------------------------------------------

/** React hook returning the typed `NetworkProxySettings` (with defaults). */
export function useNetworkProxy(): NetworkProxySettings {
  const stored = useSettingsStore((s) => s.settings?.networkProxy)
  return stored ?? DEFAULT_NETWORK_PROXY_SETTINGS
}

/** React hook returning the configured signaling URL (or `undefined` for built-in default). */
export function useConfiguredSignalingUrl(): string | undefined {
  return useSettingsStore((s) => s.settings?.signalingUrl)
}

/** Non-hook accessor — for IPC plumbing & tests. */
export function getNetworkProxy(): NetworkProxySettings {
  return useSettingsStore.getState().settings?.networkProxy ?? DEFAULT_NETWORK_PROXY_SETTINGS
}

// ---------------------------------------------------------------------------
// Push to Rust — keeps `proxy_config::current()` in sync with the UI.
// ---------------------------------------------------------------------------

/** The policy the native side accepted last, or null while that is not known. */
let policyInForce: string | null = null
/** Pushes run one at a time, so what was saved last is what stays in force. */
let pushes: Promise<unknown> = Promise.resolve()

function policyPayload(settings: NetworkProxySettings) {
  return {
    mode: settings.mode,
    protocol: settings.protocol,
    host: settings.host,
    port: settings.port,
    username: settings.username ?? null,
    bypass: settings.bypass,
    proxy_websockets: settings.proxyWebsockets,
  }
}

async function pushPolicy(settings: NetworkProxySettings, credentialChanged: boolean) {
  // Native proxy_apply resolves credentials only when the policy needs them.
  // A presence check here would make even direct traffic depend on keychain
  // availability during startup.
  const payload = policyPayload(settings)
  const serialized = JSON.stringify(payload)
  if (serialized === policyInForce && !credentialChanged) return
  // A refused policy blocks the native side, so the one before it is not in
  // force any more and has to be pushed again when the user goes back to it.
  policyInForce = null
  try {
    await invoke("proxy_apply", { input: payload })
  } catch (error) {
    notifyNetworkProxyRefused()
    throw error
  }
  policyInForce = serialized
  notifyNetworkProxyApplied()

  if (isProxyActive(settings)) {
    log.debug(`Applied proxy endpoint ${settings.protocol}://${settings.host}:${settings.port}`)
  } else {
    log.debug("Applied explicit direct network policy")
  }
}

/**
 * Send the latest proxy config to the native `proxy_apply` command. Cheap to
 * call repeatedly: a policy already in force is not sent again. No-op outside
 * Tauri and in least-privilege secondary windows, where process-level proxy
 * commands are intentionally unavailable.
 *
 * `useSettingsStore.save` already calls this for every change of
 * `networkProxy`; use {@link saveNetworkProxy} to change the settings.
 */
export function applyProxyToRust(cfg?: NetworkProxySettings | null): Promise<void> {
  return enqueuePush(cfg, false)
}

function enqueuePush(cfg: NetworkProxySettings | null | undefined, credentialChanged: boolean) {
  if (!isTauri() || !isMainAppWindow()) return Promise.resolve()
  const push = pushes.then(() => pushPolicy(cfg ?? getNetworkProxy(), credentialChanged))
  pushes = push.catch(() => undefined)
  return push
}

/**
 * Change the stored proxy settings and put them in force.
 *
 * `change` is merged into the row as it is when it is written, so an edit made
 * meanwhile in another place survives; a function may look at that row and
 * return null to change nothing after all.
 *
 * Resolves to whether the native side runs on what is stored now. Saving does
 * not fail when it refuses the policy: the settings store reports that, and
 * the status panel shows it.
 */
export async function saveNetworkProxy(
  change:
    | Partial<NetworkProxySettings>
    | ((current: NetworkProxySettings) => Partial<NetworkProxySettings> | null)
): Promise<boolean> {
  await useSettingsStore.getState().save((row) => {
    const current = row.networkProxy ?? DEFAULT_NETWORK_PROXY_SETTINGS
    const patch = typeof change === "function" ? change(current) : change
    return patch ? { networkProxy: { ...current, ...patch } } : {}
  })
  return policyInForce === JSON.stringify(policyPayload(getNetworkProxy()))
}

/** What became of the password, and whether the proxy works with it. */
export interface ProxyPasswordOutcome {
  configured: boolean
  applied: boolean
}

/**
 * Update only the keyring-backed password, then rebuild the native policy.
 *
 * Rejects when the keyring did. A policy that is refused afterwards is a
 * separate fact: clearing the password of a proxy that still has a username
 * succeeds and leaves that proxy blocked.
 */
export async function updateProxyPassword(
  mutation: ProxyPasswordMutation
): Promise<ProxyPasswordOutcome> {
  if (!isTauri() || !isMainAppWindow()) throw new Error("PROXY_CREDENTIAL_UNAVAILABLE")
  const configured = await applyProxyPasswordMutation(mutation)
  try {
    await enqueuePush(undefined, true)
    return { configured, applied: true }
  } catch (error) {
    log.warn("The proxy policy was refused after a password change", { error: String(error) })
    return { configured, applied: false }
  }
}

/** Whether the keyring holds a proxy password, in force or not. */
export async function hasProxyPassword(): Promise<boolean> {
  if (!isTauri() || !isMainAppWindow()) return false
  return applyProxyPasswordMutation({ kind: "keep" })
}

/** Read sanitized native state for the settings UI and diagnostics. */
export async function getProxyRuntimeStatus(): Promise<ProxyActiveStatus> {
  if (!isTauri() || !isMainAppWindow()) {
    return { state: "ready", credentialConfigured: false }
  }
  return invoke<ProxyActiveStatus>("proxy_get_active")
}

/** Test-only — forgets the policy in force so subsequent applyProxyToRust pushes. */
export function resetApplyProxyDedupeForTesting(): void {
  policyInForce = null
  pushes = Promise.resolve()
}

// ---------------------------------------------------------------------------
// Auto-detect — makes `mode: "auto"` a live setting, not a label.
// ---------------------------------------------------------------------------

type ProxyEndpoint = Pick<NetworkProxySettings, "protocol" | "host" | "port">

/** `localhost` in a system setting and the address a probe names are one place. */
function sameEndpoint(a: ProxyEndpoint, b: ProxyEndpoint): boolean {
  const host = (value: string) => {
    const name = normalizeProxyHostForMatch(value)
    return name === "localhost" ? "127.0.0.1" : name
  }
  return a.protocol === b.protocol && a.port === b.port && host(a.host) === host(b.host)
}

/** Whether the candidate is the endpoint the settings use in this mode. */
export function isEndpointInUse(
  settings: NetworkProxySettings,
  candidate: ExtendedProxyCandidate
): boolean {
  return settings.mode === "auto" && sameEndpoint(settings, candidate)
}

/**
 * The endpoint automatic mode should use: the stored one while it still proves
 * to be a proxy, else the best that does. Only endpoints that completed a
 * handshake count. One that asks for credentials counts when it is the stored
 * endpoint and the user gave it some, because a probe never sends them.
 */
async function detectEndpoint(stored: NetworkProxySettings): Promise<ProxyEndpoint | null> {
  const candidates = (await invoke<ExtendedProxyCandidate[]>("proxy_detect")) ?? []
  const choice =
    candidates.find(
      (candidate) =>
        sameEndpoint(candidate, stored) &&
        (candidate.verified || (candidate.authRequired && Boolean(stored.username)))
    ) ?? candidates.find((candidate) => candidate.verified)
  return choice ? { protocol: choice.protocol, host: choice.host, port: choice.port } : null
}

/** A scan takes seconds. What the user chose meanwhile wins over its result. */
function choiceUnchanged(before: NetworkProxySettings, now: NetworkProxySettings): boolean {
  return before.mode === now.mode && sameEndpoint(before, now)
}

/**
 * When the persisted proxy mode is `auto`, re-run local detection at boot and
 * adopt an endpoint that answers when the stored one no longer does. Proxy
 * clients (Clash, V2Ray, …) can pick a different port between launches, so an
 * `auto` config that was pinned once would otherwise silently break.
 *
 * No-op outside Tauri, in least-privilege secondary windows, when mode isn't
 * `auto`, or when detection finds nothing (the previously-stored host is left
 * untouched rather than wiped). Never throws — a failed probe just leaves the
 * config as-is.
 *
 * Resolves to whether it stored a new endpoint.
 */
export async function maybeAutoDetectProxy(): Promise<boolean> {
  if (!isTauri() || !isMainAppWindow()) return false
  const before = getNetworkProxy()
  if (before.mode !== "auto") return false
  try {
    const found = await detectEndpoint(before)
    if (!found || sameEndpoint(found, before)) return false
    let adopted = false
    await saveNetworkProxy((current) => {
      adopted = choiceUnchanged(before, current)
      return adopted ? { ...found, lastDetectedAt: Date.now() } : null
    })
    if (adopted) log.debug(`Auto-detect adopted proxy ${found.host}:${found.port}`)
    return adopted
  } catch (err) {
    log.warn(`Auto-detect failed: ${String(err)}`)
    return false
  }
}

/**
 * - `detected`: automatic mode is on, with an endpoint that answered.
 * - `kept`: it is on with the endpoint stored before, though none answered.
 * - `not-found`: nothing answered and nothing usable was stored; not changed.
 * - `superseded`: the user chose something else during the scan; not changed.
 */
export type AutoProxyOutcome = "detected" | "kept" | "not-found" | "superseded"

/**
 * Turn automatic mode on, together with an endpoint for it. The mode is never
 * stored alone: without an endpoint the native side refuses every request.
 * Rejects when the scan itself failed, and changes nothing then either.
 */
export async function enableAutoProxy(
  stillWanted: () => boolean = () => true
): Promise<AutoProxyOutcome> {
  const before = getNetworkProxy()
  const found = await detectEndpoint(before)
  if (!found && !isProxyActive({ ...before, mode: "auto" })) return "not-found"
  let outcome: AutoProxyOutcome = "superseded"
  await saveNetworkProxy((current) => {
    if (!stillWanted() || !choiceUnchanged(before, current)) return null
    outcome = found ? "detected" : "kept"
    return { mode: "auto", ...(found && { ...found, lastDetectedAt: Date.now() }) }
  })
  return outcome
}
