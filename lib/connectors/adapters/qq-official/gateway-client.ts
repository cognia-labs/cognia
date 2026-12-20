/**
 * QQ Official Bot gateway WebSocket client.
 *
 * QQ's gateway is modelled on Discord's (same op codes), so this mirrors the
 * Discord gateway client structure, differing only in:
 *   - IDENTIFY token format: `QQBot <access_token>` (token resolved fresh).
 *   - dispatch events: GROUP_AT / C2C / AT / DIRECT message creates + READY.
 *   - intents default covering group/C2C + public guild + direct messages.
 *
 * Inbound frames arrive via Tauri events at `connectors://ws/<id>/message`.
 */

import { connectorListen } from "@/lib/connectors/events"
import { withRequestAbort } from "@/lib/network/request-abort"
import type { AdapterHealth } from "@cognia/plugin-contract/types/connectors/adapter"
import { reconnectBackoffMs } from "../_shared/reconnect-backoff"
import {
  connectorsWsOpen,
  connectorsWsSend,
  connectorsWsClose,
} from "@/lib/connectors/tauri/commands"
import { QQ_MESSAGE_EVENTS, QQ_SYSTEM_EVENTS, QQ_AUDIT_EVENTS, type QQDispatch } from "./parse"

const OP_DISPATCH = 0
const OP_HEARTBEAT = 1
const OP_IDENTIFY = 2
const OP_RESUME = 6
const OP_RECONNECT = 7
const OP_INVALID_SESSION = 9
const OP_HELLO = 10
const OP_HEARTBEAT_ACK = 11

/**
 * Terminal QQ Gateway close codes (per QQ Open Platform & qqbot-nodejs):
 * reconnecting with the same app/config cannot recover, so stop the loop and
 * surface a `down` health reason instead of burning reconnect budgets.
 */
const FATAL_CLOSE_REASONS: Record<number, string> = {
  4010: "invalid shard",
  4011: "sharding required",
  4012: "invalid API version",
  4013: "invalid intents",
  4014: "disallowed intents",
  4914: "bot offline or sandbox-only",
  4915: "bot banned",
}

const MAX_DISPATCH_QUEUE = 512
const DEFAULT_RATE_LIMIT_DELAY_MS = 60_000
const DEFAULT_QUICK_DISCONNECT_THRESHOLD_MS = 5_000
const MAX_QUICK_DISCONNECT_COUNT = 3

/**
 * PUBLIC_GUILD_MESSAGES (1<<30) | GROUP_AND_C2C_EVENT (1<<25) |
 * DIRECT_MESSAGE (1<<12) | INTERACTION (1<<26) = 1174409216.
 */
export const DEFAULT_QQ_INTENTS = (1 << 30) | (1 << 25) | (1 << 12) | (1 << 26) | (1 << 24)

export interface QQGatewaySessionState {
  sessionId: string
  sequence: number | null
  selfId?: string
}

/** Optional durable store so Gateway RESUME can survive process restarts. */
export interface QQGatewaySessionStore {
  load: () => Promise<QQGatewaySessionState | null>
  save: (state: QQGatewaySessionState) => Promise<void>
  clear: () => Promise<void>
}

export interface QQGatewayOptions {
  /** Resolves a fresh access token for IDENTIFY (without the `QQBot ` prefix). */
  accessToken: () => Promise<string>
  /** Resolves the gateway URL (GET /gateway) — called once per connect. */
  gatewayUrl: () => Promise<string>
  intents?: number
  signal: AbortSignal
  /**
   * Fired when the platform rejects our auth/session (OP 9 INVALID_SESSION,
   * close 4004/4006/4007/4900-4913). The adapter evicts its cached app token
   * so the reconnect re-mints instead of retrying a rejected credential.
   * Errors are swallowed — the reconnect loop must never die on a callback.
   */
  onAuthInvalid?: () => void | Promise<void>
  onHealth?: (health: AdapterHealth) => void
  /** Optional scoped persistence for session_id + acknowledged sequence. */
  sessionStore?: QQGatewaySessionStore
  /**
   * When true, business dispatch sequence numbers only advance `RESUME` and
   * `sessionStore` after the caller invokes `client.ackSequence(seq)`.
   */
  deferSequenceAck?: boolean
  _backoffBaseMs?: number
  _handshakeTimeoutMs?: number
  _rateLimitDelayMs?: number
  _quickDisconnectThresholdMs?: number
}

export interface QQGatewayClient {
  readonly selfId: string
  readonly dispatches: AsyncGenerator<QQDispatch>
  /** Advance the durable resume sequence after a yielded dispatch is accepted. */
  ackSequence: (seq: number) => void
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return withRequestAbort(
    signal,
    () =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", clear)
          resolve()
        }, ms)
        const clear = () => clearTimeout(timer)
        signal.addEventListener("abort", clear, { once: true })
      })
  )
}

export function startQQGateway(opts: QQGatewayOptions): QQGatewayClient {
  const intents = opts.intents ?? DEFAULT_QQ_INTENTS
  const backoffBaseMs = opts._backoffBaseMs ?? 1000
  const rateLimitDelayMs = opts._rateLimitDelayMs ?? DEFAULT_RATE_LIMIT_DELAY_MS
  const quickDisconnectThresholdMs =
    opts._quickDisconnectThresholdMs ?? DEFAULT_QUICK_DISCONNECT_THRESHOLD_MS
  const session = { sessionId: null as string | null, sequence: null as number | null }
  let heartbeatSeq: number | null = null
  let selfId = ""
  let attempts = 0
  let quickDisconnectCount = 0
  let sessionLoaded = false
  const report = (health: AdapterHealth) => {
    if (opts.signal.aborted) return
    try {
      opts.onHealth?.(health)
    } catch {
      /* Observability cannot terminate transport. */
    }
  }
  const evictAuth = () => {
    try {
      void Promise.resolve(opts.onAuthInvalid?.()).catch(() => {})
    } catch {
      /* Cache eviction is best effort. */
    }
  }
  let hasQueuedBusiness: () => boolean = () => false
  let inFlightBusinessSeq: number | null = null
  let trailingNonBusinessSeq: number | null = null
  const persistSession = () => {
    if (!opts.sessionStore || !session.sessionId) return
    void opts.sessionStore
      .save({
        sessionId: session.sessionId,
        sequence: session.sequence,
        ...(selfId ? { selfId } : {}),
      })
      .catch(() => {})
  }
  const clearSession = () => {
    session.sessionId = null
    session.sequence = null
    heartbeatSeq = null
    inFlightBusinessSeq = null
    trailingNonBusinessSeq = null
    void opts.sessionStore?.clear().catch(() => {})
  }
  const ackSequence = (seq: number) => {
    if (!Number.isSafeInteger(seq)) return
    let nextSeq = session.sequence === null || seq > session.sequence ? seq : session.sequence
    if (inFlightBusinessSeq !== null && seq >= inFlightBusinessSeq) {
      inFlightBusinessSeq = null
    }
    if (!hasQueuedBusiness() && inFlightBusinessSeq === null && trailingNonBusinessSeq !== null) {
      if (nextSeq === null || trailingNonBusinessSeq > nextSeq) {
        nextSeq = trailingNonBusinessSeq
      }
      trailingNonBusinessSeq = null
    }
    if (nextSeq !== session.sequence) {
      session.sequence = nextSeq
      persistSession()
    }
  }

  async function* generate(): AsyncGenerator<QQDispatch> {
    if (!sessionLoaded && opts.sessionStore && !opts.signal.aborted) {
      sessionLoaded = true
      try {
        const saved = await withRequestAbort(opts.signal, () => opts.sessionStore!.load())
        if (saved?.sessionId) {
          session.sessionId = saved.sessionId
          session.sequence = saved.sequence
          heartbeatSeq = saved.sequence
          if (saved.selfId) selfId = saved.selfId
        }
      } catch {
        if (opts.signal.aborted) return
      }
    }

    while (!opts.signal.aborted) {
      const attempt = new AbortController()
      const signal = attempt.signal
      const handleId = crypto.randomUUID()
      const dispatchQueue: QQDispatch[] = []
      hasQueuedBusiness = () => dispatchQueue.length > 0
      inFlightBusinessSeq = null
      trailingNonBusinessSeq = null
      const disposers: Array<() => void> = []
      let wake: (() => void) | undefined
      let disposed = false
      let openStarted = false
      let opened = false
      const preOpenMessages: string[] = []
      let fatal = false
      let customReconnectDelayMs: number | undefined
      let authenticatedAt = 0
      let heartbeatTimer: ReturnType<typeof setTimeout> | undefined
      let handshakeTimer: ReturnType<typeof setTimeout> | undefined
      let unackedHeartbeats = 0
      let stage = "QQ gateway discovery failed"
      const active = () => !disposed && !signal.aborted && !opts.signal.aborted
      const cleanup = () => {
        if (disposed) return
        disposed = true
        clearTimeout(handshakeTimer)
        clearTimeout(heartbeatTimer)
        opts.signal.removeEventListener("abort", abort)
        wake?.()
        wake = undefined
        for (const unlisten of disposers.splice(0)) {
          try {
            unlisten()
          } catch {
            /* Dispose the remaining listeners as well. */
          }
        }
        if (openStarted) void connectorsWsClose(handleId).catch(() => {})
      }
      const abort = () => attempt.abort(opts.signal.reason)
      signal.addEventListener("abort", cleanup, { once: true })
      const fail = (reason: string, state: AdapterHealth["state"] = "degraded") => {
        if (!active()) return
        report({ state, reason })
        attempt.abort(new Error(reason))
      }
      opts.signal.addEventListener("abort", abort, { once: true })
      if (opts.signal.aborted) abort()
      const subscribe = async <T>(topic: string, callback: (event: { payload: T }) => void) => {
        await withRequestAbort(signal, () =>
          connectorListen<T>(topic, callback).then((unlisten) => {
            if (!active()) unlisten()
            else disposers.push(unlisten)
          })
        )
      }
      const send = (payload: Record<string, unknown>) =>
        withRequestAbort(signal, () => connectorsWsSend(handleId, JSON.stringify(payload)))
      const authenticated = () => {
        if (!active()) return
        clearTimeout(handshakeTimer)
        handshakeTimer = undefined
        attempts = 0
        authenticatedAt = Date.now()
        report({ state: "running" })
      }
      const heartbeat = () => {
        if (!active()) return
        if (unackedHeartbeats >= 2) return fail("QQ gateway heartbeat timed out")
        unackedHeartbeats += 1
        void send({ op: OP_HEARTBEAT, d: heartbeatSeq }).catch(() =>
          fail("QQ gateway heartbeat failed")
        )
      }
      const handleControlOrDispatch = (raw: string) => {
        if (!active()) return
        let msg: { op: number; d?: unknown; s?: number; t?: string; id?: string }
        try {
          msg = JSON.parse(raw)
        } catch {
          return
        }
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) return
        const isForwardedBusiness =
          msg.op === OP_DISPATCH &&
          typeof msg.t === "string" &&
          (QQ_MESSAGE_EVENTS.includes(msg.t) ||
            QQ_SYSTEM_EVENTS.includes(msg.t) ||
            QQ_AUDIT_EVENTS.includes(msg.t) ||
            msg.t === "INTERACTION_CREATE")
        if (msg.s !== undefined && msg.s !== null) {
          heartbeatSeq = msg.s
          if (!isForwardedBusiness) {
            // Never let a later non-forwarded dispatch advance RESUME seq past
            // an unacknowledged business dispatch (QQ-05).
            if (
              !opts.deferSequenceAck ||
              (dispatchQueue.length === 0 && inFlightBusinessSeq === null)
            ) {
              session.sequence = msg.s
            } else {
              trailingNonBusinessSeq =
                trailingNonBusinessSeq === null ? msg.s : Math.max(trailingNonBusinessSeq, msg.s)
            }
          }
        }
        switch (msg.op) {
          case OP_HELLO: {
            if (!msg.d || typeof msg.d !== "object") break
            const { heartbeat_interval } = msg.d as { heartbeat_interval: number }
            if (!Number.isFinite(heartbeat_interval) || heartbeat_interval <= 0) break
            clearTimeout(heartbeatTimer)
            const tick = () => {
              heartbeat()
              if (active()) heartbeatTimer = setTimeout(tick, heartbeat_interval)
            }
            heartbeatTimer = setTimeout(tick, Math.floor(Math.random() * heartbeat_interval))
            void (async () => {
              try {
                const token = await withRequestAbort(signal, opts.accessToken)
                if (!active()) return
                await send(
                  session.sessionId
                    ? {
                        op: OP_RESUME,
                        d: {
                          token: `QQBot ${token}`,
                          session_id: session.sessionId,
                          seq: session.sequence,
                        },
                      }
                    : {
                        op: OP_IDENTIFY,
                        d: { token: `QQBot ${token}`, intents, shard: [0, 1], properties: {} },
                      }
                )
              } catch {
                if (active()) fail("QQ gateway authentication failed")
              }
            })()
            break
          }
          case OP_DISPATCH:
            if (msg.t === "READY") {
              const ready = msg.d as { user?: { id?: string }; session_id?: string }
              if (!ready || typeof ready !== "object" || !ready.user?.id || !ready.session_id) break
              selfId = ready.user.id
              session.sessionId = ready.session_id
              persistSession()
              authenticated()
            } else if (msg.t === "RESUMED") {
              if (session.sessionId) {
                persistSession()
                authenticated()
              }
            } else if (isForwardedBusiness && msg.t) {
              if (dispatchQueue.length >= MAX_DISPATCH_QUEUE) {
                fail("QQ gateway dispatch queue overflow; reconnecting", "starting")
                break
              }
              dispatchQueue.push({
                t: msg.t,
                s: msg.s,
                op: OP_DISPATCH,
                d: msg.d as QQDispatch["d"],
                ...(typeof msg.id === "string" ? { id: msg.id } : {}),
              })
              wake?.()
              wake = undefined
            }
            break
          case OP_RECONNECT:
            fail("QQ gateway reconnect requested", "starting")
            break
          case OP_INVALID_SESSION:
            clearSession()
            evictAuth()
            fail("QQ gateway session rejected")
            break
          case OP_HEARTBEAT_ACK:
            unackedHeartbeats = 0
            break
          case OP_HEARTBEAT:
            heartbeat()
            break
        }
      }
      const handleClose = (code?: number) => {
        if (!active()) return
        if (typeof code === "number" && FATAL_CLOSE_REASONS[code] !== undefined) {
          fatal = true
          clearSession()
          fail(`QQ gateway terminal close: ${FATAL_CLOSE_REASONS[code]} (code ${code})`, "down")
          return
        }
        if (code === 4004) {
          evictAuth()
          fail("QQ gateway closed (code 4004)")
          return
        }
        if (code === 4008) {
          customReconnectDelayMs = rateLimitDelayMs
          fail("QQ gateway rate limited (code 4008)")
          return
        }
        if (code === 4009) {
          // QQ uses 4009 to ask the client to reconnect and RESUME the existing session.
          fail("QQ gateway reconnect requested (code 4009)", "starting")
          return
        }
        if (
          code === 4006 ||
          code === 4007 ||
          (typeof code === "number" && code >= 4900 && code <= 4913)
        ) {
          clearSession()
          evictAuth()
          fail(`QQ gateway closed (code ${code})`)
          return
        }
        if (authenticatedAt > 0 && Date.now() - authenticatedAt < quickDisconnectThresholdMs) {
          quickDisconnectCount += 1
          if (quickDisconnectCount >= MAX_QUICK_DISCONNECT_COUNT) {
            quickDisconnectCount = 0
            customReconnectDelayMs = rateLimitDelayMs
          }
        } else if (authenticatedAt > 0) {
          quickDisconnectCount = 0
        }
        fail(Number.isInteger(code) ? `QQ gateway closed (code ${code})` : "QQ gateway closed")
      }
      try {
        if (!active()) return
        handshakeTimer = setTimeout(
          () => fail("QQ gateway authentication timed out"),
          opts._handshakeTimeoutMs ?? 15_000
        )
        report({ state: "starting", reason: "QQ gateway awaiting authentication" })
        const url = await withRequestAbort(signal, opts.gatewayUrl)
        stage = "QQ gateway socket connection failed"
        // Native and headless hosts share this preallocated handle. Subscribe
        // before dialing because the first HELLO can precede the open result.
        // Control frames (HELLO, HEARTBEAT_ACK, HEARTBEAT, RECONNECT,
        // INVALID_SESSION) run directly here so slow business dispatch
        // consumers can never starve heartbeats (QQ-05).
        await subscribe<string>(`connectors://ws/${handleId}/message`, (event) => {
          if (!opened) {
            preOpenMessages.push(event.payload)
            return
          }
          handleControlOrDispatch(event.payload)
        })
        await subscribe<{ code?: number }>(`connectors://ws/${handleId}/close`, (event) => {
          handleClose(event.payload?.code)
        })
        await subscribe<string>(`connectors://ws/${handleId}/error`, () =>
          fail("QQ gateway socket error")
        )
        await withRequestAbort(signal, () => {
          openStarted = true
          return connectorsWsOpen(url, undefined, handleId).then((openedHandle) => {
            if (!active() || openedHandle !== handleId)
              void connectorsWsClose(openedHandle).catch(() => {})
            if (openedHandle !== handleId)
              throw new Error("Unsupported preallocated WebSocket handle")
          })
        })
        opened = true
        while (preOpenMessages.length && active()) {
          handleControlOrDispatch(preOpenMessages.shift()!)
        }
        while (active()) {
          if (!dispatchQueue.length)
            await withRequestAbort(
              signal,
              () =>
                new Promise<void>((resolve) => {
                  wake = resolve
                })
            )
          while (dispatchQueue.length && active()) {
            const next = dispatchQueue.shift()!
            if (opts.deferSequenceAck && typeof next.s === "number") {
              inFlightBusinessSeq = next.s
            } else if (!opts.deferSequenceAck && next.s !== undefined) {
              ackSequence(next.s)
            }
            yield next
          }
        }
      } catch {
        if (active()) fail(stage)
      } finally {
        hasQueuedBusiness = () => false
        inFlightBusinessSeq = null
        trailingNonBusinessSeq = null
        attempt.abort()
        cleanup()
      }
      if (opts.signal.aborted || fatal) return
      attempts += 1
      const waitMs = customReconnectDelayMs ?? reconnectBackoffMs(backoffBaseMs, attempts)
      try {
        await delay(waitMs, opts.signal)
      } catch {
        return
      }
    }
  }
  return {
    get selfId() {
      return selfId
    },
    dispatches: generate(),
    ackSequence,
  }
}
