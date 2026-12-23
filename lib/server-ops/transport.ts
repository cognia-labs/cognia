"use client"

/**
 * Platform-routed transport for the Ops Controller client (ADR-0059).
 *
 * The controller lives on whatever host the operator enrolled, which means the
 * WebView cannot talk to it directly on any shell:
 *
 *   - **Tauri desktop** — `tauri.conf.json`'s `connect-src` allowlists a fixed
 *     set of origins, and a user-entered controller is never on it. A renderer
 *     `fetch` is blocked by CSP before it reaches the network, so requests go
 *     through `proxyFetch` (the native `proxy_http_request` bridge), which also
 *     picks up the desktop proxy policy. `connectorsHttpRequest` would work too
 *     but carries a 5 req/s per-host token bucket sized for chat platforms —
 *     enough to throttle a fleet refresh, which fans out one request per server.
 *   - **Capacitor mobile** — the WebView origin is `capacitor://`, and a
 *     self-hosted controller sends no CORS headers, so `CapacitorHttp.request`
 *     is the only path. Same reasoning as `lib/webdav/transport.ts`.
 *   - **Web** — an ordinary browser `fetch`, which reaches a controller only if
 *     that controller opts into CORS. [`opsTransportKind`] reports `"browser"`
 *     so the UI can say as much instead of failing opaquely.
 *
 * Live events are a separate problem from requests. `GET /v1/events` is an SSE
 * body that never ends, so neither buffered native bridge can carry it: they
 * resolve on the last byte, which never arrives. Desktop therefore streams
 * through a dedicated native command (`server_ops_events_open`), a browser
 * reads the `fetch` body as it arrives, and the Capacitor shell re-reads the
 * history on a timer — see [`supportsLiveOperationEvents`].
 */

import { safeUnlisten } from "@/lib/tauri/safe-unlisten"
import { listen } from "@tauri-apps/api/event"
import { invoke } from "@tauri-apps/api/core"

import {
  createPlatformFetch,
  platformFetchKind,
  PlatformFetchUnavailableError,
  type PlatformFetchKind,
} from "@/lib/network/platform-fetch"
import {
  decodeEvent,
  opsErrorFrom,
  OpsError,
  type OperationEvent,
  type OpsEventStream,
  type OpsFetch,
} from "./client"

export type OpsTransportKind = PlatformFetchKind

/**
 * Which transport this shell will use for controller traffic.
 *
 * The routing itself is not controller-specific and lives in
 * `lib/network/platform-fetch.ts`; the diagnostic service console reaches a
 * user-configured host under exactly the same three constraints.
 */
export function opsTransportKind(): OpsTransportKind {
  return platformFetchKind()
}

/**
 * Whether this shell can hold the controller's SSE stream open.
 *
 * False where the only transport is buffered. Callers re-read the operation
 * history there rather than pretending the fleet is live.
 */
export function supportsLiveOperationEvents(): boolean {
  return opsTransportKind() !== "capacitor"
}

/**
 * The `fetch` implementation this shell should give [`OpsClient`].
 *
 * Wraps the shared platform fetch so a missing native bridge still surfaces as
 * an `OpsError` with the `network_unavailable` code the client's callers
 * already branch on.
 */
export function createOpsFetch(): OpsFetch {
  const platform = createPlatformFetch()
  return async (input, init) => {
    try {
      return await platform(input, init)
    } catch (cause) {
      if (cause instanceof PlatformFetchUnavailableError) {
        throw new OpsError("network_unavailable", 0, cause.message)
      }
      throw cause
    }
  }
}

/** One message on the native `server-ops://events/<streamId>` channel. */
type NativeStreamMessage =
  | { kind: "open" }
  | { kind: "event"; id: string | null; event: string | null; data: string; retry: number | null }
  /** `error` is the controller's own answer when it has a `status`. */
  | { kind: "closed"; error: string | null; status: number | null }

function streamId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `ops-events-${Date.now()}-${Math.random()}`
}

/**
 * Stream `/v1/events` through the native command, yielding each operation
 * event as it arrives.
 *
 * The generator ends when the controller closes the stream, when the native
 * task fails, or when `signal` aborts — a failure surfaces as an `OpsError` so
 * the caller's reconnect loop can tell an expired token from a dead host.
 */
async function* nativeEventStream(
  options: Parameters<OpsEventStream>[0] & {
    controllerUrl: string
    accessToken: () => Promise<string>
  }
): AsyncGenerator<OperationEvent> {
  const token = await options.accessToken()
  if (!token) throw new OpsError("authentication_required", 401, "Authentication is required")
  // A caller that supplies no signal wants the stream to run until the
  // controller ends it; a never-aborting signal expresses that without
  // scattering optional checks through the loop below.
  const signal = options.signal ?? new AbortController().signal
  if (signal.aborted) return

  const id = streamId()
  const pending: OperationEvent[] = []
  let finished: { failure: OpsError | null } | null = null
  // Resolved by whichever arrives first — an event, the close message, or the
  // abort. Recreated after every wake-up so no wake-up is missed between waits.
  let wake: (() => void) | null = null
  const notify = () => {
    wake?.()
    wake = null
  }

  const unlisten = await listen<NativeStreamMessage>(`server-ops://events/${id}`, (message) => {
    const payload = message.payload
    if (payload.kind === "event") {
      const event = decodeEvent(payload.data)
      if (event) pending.push(event)
    } else if (payload.kind === "closed") {
      const { error, status } = payload
      if (status !== null) finished = { failure: opsErrorFrom(status, error ?? "") }
      else finished = { failure: error ? new OpsError("event_stream_failed", 0, error) : null }
    } else if (!signal.aborted) {
      options.onOpen?.()
    }
    notify()
  })
  const onAbort = () => notify()
  signal.addEventListener("abort", onAbort, { once: true })

  try {
    await invoke("server_ops_events_open", {
      streamId: id,
      controllerUrl: options.controllerUrl,
      accessToken: token,
      lastEventId: options.lastEventId === undefined ? null : String(options.lastEventId),
    })

    for (;;) {
      while (pending.length > 0) {
        if (signal.aborted) return
        yield pending.shift() as OperationEvent
      }
      if (signal.aborted) return
      if (finished) {
        const { failure } = finished as { failure: OpsError | null }
        if (failure) throw failure
        return
      }
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    }
  } finally {
    safeUnlisten(unlisten)
    signal.removeEventListener("abort", onAbort)
    // Idempotent on the native side — a stream that already ended reports
    // `false` rather than failing, which is the normal shape of an effect
    // cleanup racing a server-side disconnect.
    void invoke("server_ops_events_close", { streamId: id }).catch(() => undefined)
  }
}

/**
 * The native event stream where the renderer cannot read the body itself, or
 * `null` where [`OpsClient`]'s own reader applies.
 */
export function createOpsEventStream(options: {
  controllerUrl: string
  accessToken: () => Promise<string>
}): OpsEventStream | null {
  if (opsTransportKind() !== "tauri") return null
  return (streamOptions) =>
    nativeEventStream({
      controllerUrl: options.controllerUrl,
      accessToken: options.accessToken,
      ...streamOptions,
    })
}
