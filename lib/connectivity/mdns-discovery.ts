"use client"

/**
 * mDNS / Bonjour discovery (Wave 1.5 / M2.9).
 *
 * Two roles:
 *   - **Mobile**: scans for `_cognia._tcp` services on the LAN and surfaces
 *     them to the pair page's "附近设备" list, via `capacitor-zeroconf`
 *     (registered at mobile boot from `PluginHeaders`, see
 *     `lib/capacitor/register-plugins.ts`). When the plugin is absent
 *     `subscribe()` degrades to a no-op and `lan-scanner` falls back to the
 *     IP-segment probe.
 *   - **Desktop**: advertises via Rust
 *     (`crates/cognia-companion-connectivity/src/mdns.rs`), and browses via
 *     `lib/connectivity/mdns-browse.ts`. The Tauri command surface is kept
 *     here so any TS code that wants to start/stop the broadcaster has one
 *     place to import.
 */

import { makeDefaultLoader } from "@/lib/capacitor/_shared"
import { isTauri } from "@/lib/platform/detect"

export interface DiscoveredService {
  /** Display name pulled from the service instance, e.g. `cognia-AB12CD`. */
  name: string
  /** Resolved hostname for the advertising machine. */
  hostname: string
  /** First IP (v4 preferred) the service resolved to. */
  ip: string
  /** Service port. */
  port: number
  /** TXT records, decoded as plain strings. */
  txt: Record<string, string>
}

/**
 * The native browse could not run, or stopped. Distinct from "nothing found":
 * a browse that never searched proves no absence.
 *
 * - `start-failed`: the native `watch` call itself rejected.
 * - `browse-failed`: the browse started and the platform then reported an
 *   error through the watch callback. On iOS this is
 *   `netServiceBrowser(_:didNotSearch:)`, which is what a denied Local
 *   Network permission produces; the plugin forwards only the error
 *   dictionary's keys, so the cause (denial vs. a network fault) cannot be
 *   told apart here.
 */
export interface MdnsBrowseError {
  kind: "start-failed" | "browse-failed"
  message: string
}

interface MdnsScannerShape {
  startScan(opts: { serviceType: string }): Promise<void>
  stopScan(): Promise<void>
  addListener(
    event: "serviceFound",
    handler: (svc: DiscoveredService) => void
  ): Promise<{ remove(): Promise<void> | void }>
  addListener(
    event: "browseError",
    handler: (error: MdnsBrowseError) => void
  ): Promise<{ remove(): Promise<void> | void }>
}

export type MdnsLoader = () => Promise<MdnsScannerShape>

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === "string") return message
  }
  return String(error)
}

const SERVICE_TYPE = "_cognia._tcp"

/**
 * Shape of the upstream `capacitor-zeroconf` plugin we care about. Kept
 * minimal so the dynamic-import never pulls in extra surface, and so this
 * module remains testable without the native side present.
 */
export interface ZeroconfWatchResult {
  /** `added` = seen but unresolved; `resolved` = addresses available. */
  action: "added" | "removed" | "resolved"
  service: {
    name?: string
    hostname?: string
    ipv4Addresses?: string[]
    ipv6Addresses?: string[]
    port?: number
    txtRecord?: Record<string, string>
  }
}

interface ZeroconfPluginShape {
  watch(
    opts: { type: string; domain: string },
    callback: (result?: ZeroconfWatchResult, error?: unknown) => void
  ): Promise<string>
  unwatch(opts: { type: string; domain: string }): Promise<void>
}

const loadZeroconf = makeDefaultLoader<ZeroconfPluginShape>("capacitor-zeroconf", "ZeroConf")
const NATIVE_SERVICE = { type: `${SERVICE_TYPE}.`, domain: "local." }

// The native plugin owns one watch per service type. Share it across the pair
// page and reconnect controller; one caller stopping must not stop the other.
interface NativeSubscriber {
  found: (svc: DiscoveredService) => void
  failed?: (error: MdnsBrowseError) => void
}
const nativeSubscribers = new Map<symbol, NativeSubscriber>()
let nativeOperations: Promise<void> = Promise.resolve()
let watchGeneration = 0
function serializeNativeScan(action: () => Promise<void>): Promise<void> {
  const operation = nativeOperations.then(action)
  nativeOperations = operation.catch(() => undefined)
  return operation
}

const defaultMobileLoader: MdnsLoader = async () => {
  const plugin = await loadZeroconf()
  const lease = Symbol("mdns scan")
  let listener: ((svc: DiscoveredService) => void) | undefined
  let errorListener: ((error: MdnsBrowseError) => void) | undefined
  return {
    startScan() {
      return serializeNativeScan(async () => {
        if (nativeSubscribers.has(lease) || !listener) return
        nativeSubscribers.set(lease, { found: listener, failed: errorListener })
        if (nativeSubscribers.size > 1) return
        const generation = ++watchGeneration
        try {
          // Android and iOS emit through the watch callback, not 'discover'.
          // Android also sends an empty initial callback acknowledgement.
          await plugin.watch(NATIVE_SERVICE, (result, error) => {
            if (generation !== watchGeneration) return
            if (error) {
              // The native browse stopped (iOS `didNotSearch`, which a denied
              // Local Network permission produces). Every subscriber of the
              // shared watch learns it, and the dead watch is released so the
              // next scan starts a fresh one instead of joining a browse that
              // will never report again.
              const failed = [...nativeSubscribers.values()]
              nativeSubscribers.clear()
              watchGeneration += 1
              void serializeNativeScan(() => plugin.unwatch(NATIVE_SERVICE).catch(() => undefined))
              const browseError: MdnsBrowseError = {
                kind: "browse-failed",
                message: errorMessage(error),
              }
              for (const subscriber of failed) subscriber.failed?.(browseError)
              return
            }
            if (result?.action !== "resolved") return
            const svc = result.service
            const ip = svc.ipv4Addresses?.[0] ?? svc.ipv6Addresses?.[0]
            if (!ip || !svc.port || svc.port < 1 || svc.port > 65535) return
            const discovered: DiscoveredService = {
              name: svc.name ?? "cognia",
              hostname: svc.hostname ?? svc.name ?? ip,
              ip,
              port: svc.port,
              txt: svc.txtRecord ?? {},
            }
            for (const subscriber of nativeSubscribers.values()) subscriber.found(discovered)
          })
        } catch (error) {
          nativeSubscribers.delete(lease)
          watchGeneration += 1
          await plugin.unwatch(NATIVE_SERVICE).catch(() => undefined)
          throw error
        }
      })
    },
    stopScan() {
      return serializeNativeScan(async () => {
        if (!nativeSubscribers.delete(lease) || nativeSubscribers.size > 0) return
        watchGeneration += 1
        await plugin.unwatch(NATIVE_SERVICE)
      })
    },
    async addListener(
      event: "serviceFound" | "browseError",
      handler: ((svc: DiscoveredService) => void) | ((error: MdnsBrowseError) => void)
    ) {
      if (event === "browseError") {
        errorListener = handler as (error: MdnsBrowseError) => void
        return {
          remove: () => {
            errorListener = undefined
            const subscriber = nativeSubscribers.get(lease)
            if (subscriber) subscriber.failed = undefined
          },
        }
      }
      listener = handler as (svc: DiscoveredService) => void
      return {
        remove: () => {
          listener = undefined
          nativeSubscribers.delete(lease)
        },
      }
    },
  }
}

export type Unsubscribe = () => void

export interface SubscribeOptions {
  /** Test seam — replaces the native Zeroconf adapter. */
  loader?: MdnsLoader
  /**
   * Told when the native browse could not start or stopped with an error.
   * Not called when the platform has no mDNS plugin at all (web, desktop):
   * that is "unsupported", not a failure.
   */
  onError?: (error: MdnsBrowseError) => void
}

/**
 * Subscribe to discovered cognia services. Returns a no-op unsubscriber on
 * non-mobile platforms. The handler may be called many times — dedupe by
 * `hostname:port` if the caller wants a stable list.
 *
 * A browse that fails reports through `onError` instead of looking like an
 * empty network: the caller must not tell the user "no Host found" for a
 * search that never ran.
 */
export async function subscribe(
  handler: (svc: DiscoveredService) => void,
  options: SubscribeOptions = {}
): Promise<Unsubscribe> {
  const { loader = defaultMobileLoader, onError } = options
  let scanner: MdnsScannerShape
  try {
    scanner = await loader()
  } catch {
    return () => {}
  }
  let listener: { remove(): Promise<void> | void } | undefined
  let errorListener: { remove(): Promise<void> | void } | undefined
  let disposed = false
  const release = async () => {
    await Promise.all([
      Promise.resolve(listener?.remove()).catch(() => undefined),
      Promise.resolve(errorListener?.remove()).catch(() => undefined),
    ])
  }
  try {
    listener = await scanner.addListener("serviceFound", (svc) => {
      if (!disposed) handler(svc)
    })
    errorListener = await scanner.addListener("browseError", (error) => {
      if (!disposed) onError?.(error)
    })
    await scanner.startScan({ serviceType: SERVICE_TYPE })
    return async () => {
      if (disposed) return
      disposed = true
      try {
        await scanner.stopScan()
      } catch {
        // Best effort.
      }
      await release()
    }
  } catch (error) {
    disposed = true
    await scanner.stopScan().catch(() => undefined)
    await release()
    onError?.({ kind: "start-failed", message: errorMessage(error) })
    return () => {}
  }
}

/**
 * Tauri-side broadcaster control. Calls into the Rust `mdns_broadcaster_*`
 * commands (Wave 1.5). Returns `false` on web (no-op).
 */
export interface BroadcastOptions {
  port: number
  appVersion: string
  tlsFingerprint: string
  /** Defaults to `cognia-<random>`. */
  instanceName?: string
}

export interface TauriInvoker {
  invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>
}

const tauriInvoker: () => Promise<TauriInvoker | null> = async () => {
  try {
    if (!isTauri()) return null
    const moduleId = "@tauri-apps/api/core"
    const mod = (await import(/* webpackIgnore: true */ moduleId)) as TauriInvoker
    return mod
  } catch {
    return null
  }
}

export async function startBroadcast(
  opts: BroadcastOptions,
  loader: () => Promise<TauriInvoker | null> = tauriInvoker
): Promise<
  | { kind: "started"; fullname: string }
  | { kind: "unsupported" }
  | { kind: "error"; message: string }
> {
  const invoker = await loader()
  if (!invoker) return { kind: "unsupported" }
  try {
    const fullname = await invoker.invoke<string>("companion_mdns_start", {
      port: opts.port,
      appVersion: opts.appVersion,
      tlsFingerprint: opts.tlsFingerprint,
      instanceName: opts.instanceName,
    })
    return { kind: "started", fullname }
  } catch (err: unknown) {
    return {
      kind: "error",
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function stopBroadcast(
  loader: () => Promise<TauriInvoker | null> = tauriInvoker
): Promise<{ kind: "stopped" } | { kind: "unsupported" }> {
  const invoker = await loader()
  if (!invoker) return { kind: "unsupported" }
  try {
    await invoker.invoke("companion_mdns_stop")
    return { kind: "stopped" }
  } catch {
    return { kind: "stopped" }
  }
}
