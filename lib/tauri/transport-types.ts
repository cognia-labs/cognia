/**
 * Unified transport contract for Rust/server-side calls from the React UI.
 *
 * The same interface backs three runtime contexts:
 * - Tauri desktop  → `TauriTransport` (invoke/listen via `@tauri-apps/api`)
 * - Capacitor mobile → `CompanionTransport` (HTTP/WS to the desktop's axum server)
 * - Plain web      → `WebStubTransport` (rejects every call with a clear error)
 *
 * Pinning the contract here lets `lib/tauri.ts` swap implementations at module
 * load time without touching any consumer of the named-export wrappers.
 */
export interface TransportCallOptions {
  /** Stop waiting for this RPC and cancel any outstanding HTTP attempt. */
  signal?: AbortSignal
  /**
   * Stable key owned by a durable queue row. Remote transports must reuse it
   * across retries and channel fallback so the host can deduplicate writes.
   */
  idempotencyKey?: string
  /**
   * W3C `traceparent` of the caller's span. A remote transport hands it to the
   * Host, which parents its `companion.rpc.execute` span on it (the Host
   * validates the value; a malformed one is dropped there). The WebRTC/relay
   * frame always carries it; HTTPS sends the header only where the browser will
   * not preflight it, because a Host that predates the header in its CORS
   * allowlist would refuse every cross-origin call. A local transport has no
   * process hop and ignores it.
   */
  traceparent?: string
  /**
   * What to do when a Host answers that a command under this key still runs
   * (an unfinished `Operation`, ADR-0175). A remote transport asks again until
   * the command ends or the call's own deadline passes. `"return"` hands the
   * document over at once, for a caller that waits longer than one call: the
   * outbound queue.
   */
  runningOperation?: "return"
}

const ZERO_TRACE_ID = "0".repeat(32)
const ZERO_PARENT_ID = "0".repeat(16)
const W3C_TRACEPARENT_V00_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/

/**
 * Validate a strict W3C Trace Context version-00 `traceparent` header value:
 * lowercase hex, version `00`, and non-zero trace-id and parent-id.
 */
export function traceparentHeaderValue(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  const match = W3C_TRACEPARENT_V00_RE.exec(trimmed)
  if (!match) return undefined
  if (match[1] === ZERO_TRACE_ID || match[2] === ZERO_PARENT_ID) return undefined
  return trimmed
}

function randomHexBytes(byteCount: number): string {
  const bytes = new Uint8Array(byteCount)
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < byteCount; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  // Ensure non-zero per W3C Trace Context spec.
  if (bytes.every((b) => b === 0)) bytes[byteCount - 1] = 1
  let hex = ""
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0")
  return hex
}

/** Mint a sampled W3C Trace Context version-00 `traceparent`. */
export function mintW3cTraceparent(): string {
  return `00-${randomHexBytes(16)}-${randomHexBytes(8)}-01`
}

/** Keep command deadlines identical across HTTPS, WebRTC and encrypted relay. */
/**
 * The package changes a Host runs through its plugin manager
 * (`HOST_PACKAGE_COMMANDS` in `lib/plugin/lifecycle/host-package-change.ts`,
 * kept equal by its test; this transport leaf does not import plugin code).
 */
export const HOST_PACKAGE_CHANGE_COMMANDS: ReadonlySet<string> = new Set([
  "plugin_install",
  "plugin_install_from_github",
  "plugin_uninstall",
  "plugin_commit_staged_update",
  "plugin_backup_restore",
])

/** The steps of "Other tools" (ADR-0279) that wait for a program or a server. */
const SLOW_DISCOVERY_STEPS = new Set([
  "discovery_read:records",
  "discovery_read:worktree_sources",
  "discovery_mutate:action_run",
  "discovery_mutate:remove",
  "mcp_sign_in:start",
  "mcp_sign_in:complete",
])

/**
 * The option of an `agent_send` that asks the paired Host to run the setup of
 * its own environment before it starts the turn. The Host takes it off again
 * when it admits the turn (`lib/work-submission/paired-turn-adapter.ts`).
 */
export const HOST_ENVIRONMENT_SETUP_OPTION = "hostEnvironmentSetup"

export function transportCommandTimeoutMs(
  command: string,
  params?: Record<string, unknown>
): number {
  // A pipe or exit wait can span the full native timeout (600s), trailing
  // output retention (60s) and one transport round trip. Launch is immediate.
  if (command === "plugin_api_invoke") {
    const request = params?.request as { api?: string } | undefined
    const api = request?.api
    if (api === "shell:wait" || api === "shell:read" || api === "shell:write") return 690_000
    // An endpoint call may take 120s when the plugin asks for it.
    if (api === "endpoint:run" || api === "endpoint:fetch") return 150_000
  }
  // First launch can install the broker (60s) and language pack (120s) before
  // the startup probe (30s). Leave download/proxy-install headroom, bounded so
  // a lost response still settles. Other RPCs retain their normal deadline.
  if (command === "codeserver_ensure") return 300_000
  // A send that asks for the setup of the Host's environment is answered only
  // once that ended.
  // The Host itself waits 5_460s (`crates/cognia-companion/src/paired_turn.rs`).
  if (
    command === "agent_send" &&
    (params?.options as Record<string, unknown> | undefined)?.[HOST_ENVIRONMENT_SETUP_OPTION] ===
      true
  )
    return 5_490_000
  // A task shell command may run an hour once started (ADR-0224), and the
  // Host first prepares its runtime (an image pull, lifecycle hooks).
  if (command === "environment_task_shell_exec") return 3_900_000
  // Native media operations run bounded FFmpeg jobs. Include metadata probes
  // and reply transfer headroom so every remote transport waits for the same job.
  if (command === "plugin_media_get_video_frame") return 180_000
  if (command === "video_analyze") return 660_000
  if (command === "video_trim") return 1_260_000
  if (command === "plugin_media_concatenate_videos" || command === "plugin_media_export_video")
    return 3_300_000
  if (command === "video_get_info" || command === "plugin_media_add_transition") return 90_000
  // A plugin transfer installs and activates whole plugin trees on the host,
  // which allows itself 300s for it (ADR-0224); wait for that answer.
  if (command === "plugin_cogpack_transfer_install" || command === "plugin_cogpack_install_staged")
    return 330_000
  // A package change a device asks for runs through the Host's plugin manager,
  // which may download a tree and restart the plugin; the Host allows 300s.
  if (HOST_PACKAGE_CHANGE_COMMANDS.has(command)) return 330_000
  // Reads queue behind each other for 20s each, an action may take 120s. The
  // Host waits 140s.
  if (SLOW_DISCOVERY_STEPS.has(`${command}:${String(params?.op)}`)) return 150_000
  return 30_000
}

export type TransportBinaryResource = {
  kind: "session-media"
  sessionId: string
  /** Lower-case SHA-256 content hash. */
  hash: string
  variant: "thumbnail" | "canonical" | "original"
}

export interface TransportBinaryResponse {
  bytes: Uint8Array
  mediaType: string
  etag?: string
}

export interface Transport {
  /**
   * Best-effort readiness for subscriptions already requested. An explicit
   * timeout bounds the wait; return does not confer authority or guarantee
   * readiness after registration failure, cancellation or a remote timeout.
   */
  whenSubscribed?(channels: readonly string[], timeoutMs?: number): Promise<void>
  /** True only for accepted subscriptions on the current connected event socket. */
  hasSubscribedChannels?(channels: readonly string[]): boolean
  /**
   * Invoke a named command on the underlying runtime and wait for its result.
   *
   * Implementations MUST reject (not throw synchronously) so callers can rely
   * on `await transport.call(...)` semantics regardless of the backend.
   */
  call<T = unknown>(
    name: string,
    args?: Record<string, unknown>,
    options?: TransportCallOptions
  ): Promise<T>

  /**
   * Subscribe to a named event channel; `handler` runs for every payload the
   * runtime emits on that channel. The returned function detaches the handler;
   * implementations MUST make repeat calls to it safe (idempotent).
   */
  subscribe<T = unknown>(event: string, handler: (payload: T) => void): () => void

  /**
   * Subscribe and resolve once the listener is attached, or reject when it
   * cannot be: for a caller whose success means "now watching" (a native
   * watcher started next to it), where `subscribe`'s diagnostic-only failure
   * would leave it believing it listens. Optional: only a transport whose
   * attach can fail implements it (Tauri). The returned function is idempotent.
   */
  subscribeAttached?<T = unknown>(event: string, handler: (payload: T) => void): Promise<() => void>

  /**
   * Read a bounded binary resource without expanding it through JSON/base64.
   * Optional for legacy/local transports; callers capability-detect it and
   * retain the existing message URL path when unavailable.
   */
  readBinary?(resource: TransportBinaryResource): Promise<TransportBinaryResponse>
}
