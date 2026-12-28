/** Native observation reconnects automatically. Explicit control never reconnects
 * and each input consumes exactly one proof.
 *
 * One controller's clicks, keys and text are one ordered sequence. With Host
 * receipts the next one goes out only after the one before it was carried out,
 * and a click, key or text that was not holds back everything typed after it:
 * it could land in the field the user meant to leave.
 */
import {
  closeRemoteDesktopSession,
  openRemoteDesktopSession,
  renewRemoteDesktopSession,
  REMOTE_DESKTOP_RENEW_MS,
  RemoteDesktopError,
} from "./host-client"
import {
  encodeNativeInput,
  MAX_TYPED_TEXT_BYTES,
  NativeFrameDecoder,
  typedTextBytes,
  type NativeFrame,
  type NativeInputResult,
  type NativeControlInput,
} from "./frames"
import {
  openRemoteDesktopStream,
  type RemoteDesktopRawChannel,
  type RemoteDesktopStream,
} from "./stream"
import { placesFocus, repeatsClick } from "./pointer"
import type { RemoteDesktopHostRef } from "./types"

/** Also how long an open connection may go without its first picture. */
export const NATIVE_OPEN_TIMEOUT_MS = 15_000
const RECEIPT_TIMEOUT_MS = 15_000
const MAX_QUEUED_INPUTS = 32
export const NATIVE_RECONNECT_MS = [500, 1000, 2000, 4000, 8000] as const
/** Every yielded value includes the current JPEG, including header-only ticks.
 * Compare jpeg identity to avoid decoding unchanged pixels; always update proof.
 */
export interface NativeFrameStream extends AsyncIterable<NativeFrame> {
  close(): void
  input(input: SequencedInput, observed?: NativeFrame): void
  /** The user saw the hold and goes on typing where the focus is now. */
  resumeTyping(): void
}
type SequencedInput = Omit<NativeControlInput, "frameId">
/** The input that was not carried out, and how many after it were not sent. */
export interface NativeInputHold {
  sequence: number
  status: Exclude<NativeInputResult["status"], "accepted">
  dropped: number
}
export interface NativeFrameStreamOptions {
  signal?: AbortSignal
  onInputResult?: (result: NativeInputResult) => void
  /** Actions that never reached the Host when control ended. */
  onUnsentInputs?: (count: number) => void
  /** Typing is held back, or `null` once it may go on. */
  onHold?: (hold: NativeInputHold | null) => void
  /** Control ended without the caller closing it. */
  onControlLost?: (error: unknown) => void
  onReconnect?: (attempt: number, error: unknown) => void
  mode?: "view" | "control"
  takeover?: boolean
}
export interface NativeFrameStreamDeps {
  openSession?: typeof openRemoteDesktopSession
  renewSession?: typeof renewRemoteDesktopSession
  closeSession?: typeof closeRemoteDesktopSession
  openStream?: typeof openRemoteDesktopStream
  socket?: (url: string) => WebSocket
}
type Channel = WebSocket | RemoteDesktopRawChannel

interface LiveConnection {
  ended: Promise<unknown>
  close(): void
  input(input: SequencedInput, observed?: NativeFrame): void
  resumeTyping(): void
}
function lost(): RemoteDesktopError {
  return new RemoteDesktopError("remote_desktop_connection_lost")
}
function abortError(): Error {
  return new DOMException("Aborted", "AbortError")
}

/** Cancellation rejects promptly even when RPC/transport cannot be canceled.
 * A late response is still reclaimed; a dead Host never gates local cleanup.
 */
function interruptible<T>(
  work: Promise<T>,
  signal: AbortSignal,
  reclaim: (value: T) => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error, value?: T) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      if (error) reject(error)
      else resolve(value as T)
    }
    const onAbort = () => finish(abortError())
    const timer = setTimeout(() => finish(lost()), NATIVE_OPEN_TIMEOUT_MS)
    signal.addEventListener("abort", onAbort, { once: true })
    if (signal.aborted) onAbort()
    void work.then(
      (value) => {
        if (settled) reclaim(value)
        else finish(undefined, value)
      },
      (error: unknown) => finish(error instanceof Error ? error : lost())
    )
  })
}

/** Initial open rejects so a viewer can fall back to its existing frame RPC.
 * After opening, observation reconnects with bounded exponential backoff.
 * `close`/AbortSignal cancels reconnect, renewal, transport and broker session.
 * The async iterator holds only the newest undelivered decoded frame.
 */
export async function openNativeFrameStream(
  host: RemoteDesktopHostRef,
  targetId: `sandbox:${string}` | `managed-desktop:${string}`,
  options: NativeFrameStreamOptions = {},
  deps: NativeFrameStreamDeps = {}
): Promise<NativeFrameStream> {
  if (!/^(sandbox|managed-desktop):.+$/.test(targetId))
    throw new RemoteDesktopError("remote_desktop_frame_invalid")
  const controller = new AbortController()
  const { signal } = controller
  let latest: NativeFrame | undefined
  let pending: ((result: IteratorResult<NativeFrame>) => void) | undefined
  let live: LiveConnection | undefined
  let stopped = false
  const close = () => {
    if (stopped) return
    stopped = true
    controller.abort()
    options.signal?.removeEventListener("abort", close)
    latest = undefined
    pending?.({ done: true, value: undefined })
    pending = undefined
    void live?.close()
  }
  if (options.signal?.aborted) throw abortError()
  options.signal?.addEventListener("abort", close, { once: true })
  const deliver = (frame: NativeFrame) => {
    if (stopped) return
    if (pending) {
      const resolve = pending
      pending = undefined
      resolve({ done: false, value: frame })
    } else latest = frame
  }
  const connect = async (): Promise<LiveConnection> => {
    if (stopped) throw abortError()
    const closeSession = (sessionId: string) => {
      void (deps.closeSession ?? closeRemoteDesktopSession)(host, sessionId).catch(() => undefined)
    }
    const session = await interruptible(
      (deps.openSession ?? openRemoteDesktopSession)(host, {
        targetId,
        bindingId: "native",
        mode: options.mode ?? "view",
        takeover: options.mode === "control" && (options.takeover ?? true),
      }),
      signal,
      (late) => closeSession(late.sessionId)
    )
    let transport: RemoteDesktopStream | undefined
    let channel: Channel | undefined
    let renewTimer: ReturnType<typeof setInterval> | undefined
    let cleaned = false
    let end!: (error: unknown) => void
    const ended = new Promise<unknown>((resolve) => {
      end = resolve
    })
    let socket: WebSocket | undefined
    let sequence = 0
    let wheel:
      | {
          point: NonNullable<NativeControlInput["point"]>
          dx: number
          dy: number
          frame: NativeFrame
          timer: ReturnType<typeof setTimeout>
        }
      | undefined
    let firstFrame: ReturnType<typeof setTimeout> | undefined
    let proof: NativeFrame | undefined
    let usedFrame: string | undefined
    let lastSent: SequencedInput | undefined
    let inFlight:
      { sequence: number; input: SequencedInput; timer: ReturnType<typeof setTimeout> } | undefined
    let hold: NativeInputHold | undefined
    const queue: { sequence: number; input: SequencedInput }[] = []
    const setHold = (next: NativeInputHold | undefined) => {
      hold = next
      options.onHold?.(next ?? null)
    }
    /** Follow an outcome: a carried-out click ends a hold, a failure starts one. */
    const conclude = (input: SequencedInput, { sequence, status }: NativeInputResult) => {
      if (cleaned) return
      if (status === "accepted") {
        if (hold && sequence > hold.sequence && placesFocus(input.action)) setHold(undefined)
        return
      }
      if (input.action.kind === "scroll") return
      // What was typed before the failed input does not depend on it.
      const kept = queue.filter((queued) => queued.sequence < sequence)
      const dropped = (hold?.dropped ?? 0) + queue.length - kept.length
      queue.splice(0, queue.length, ...kept)
      setHold(
        hold && hold.sequence > sequence ? { ...hold, dropped } : { sequence, status, dropped }
      )
    }
    const settle = (result: NativeInputResult) => {
      if (inFlight?.sequence !== result.sequence) return
      const { input, timer } = inFlight
      clearTimeout(timer)
      inFlight = undefined
      // The Host spends every proof it had issued when it carries an input out.
      usedFrame = proof?.frameId
      options.onInputResult?.(result)
      conclude(input, result)
    }
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearTimeout(firstFrame)
      clearTimeout(wheel?.timer)
      const unsent = queue.length + (wheel && (wheel.dx || wheel.dy) ? 1 : 0)
      wheel = undefined
      queue.length = 0
      if (inFlight) settle({ sequence: inFlight.sequence, status: "unknown" })
      if (unsent) options.onUnsentInputs?.(unsent)
      if (renewTimer) clearInterval(renewTimer)
      signal.removeEventListener("abort", onAbort)
      if (socket) socket.onopen = null
      if (channel) {
        channel.onmessage = null
        channel.onclose = null
        channel.onerror = null
        try {
          socket?.close()
        } catch {
          /* Already closed. */
        }
      }
      try {
        transport?.close()
      } catch {
        /* Continue session cleanup. */
      }
      end(lost())
      closeSession(session.sessionId)
    }
    const onAbort = () => cleanup()
    signal.addEventListener("abort", onAbort, { once: true })
    try {
      if (stopped) throw abortError()
      // Defend against a mismatched/older Host returning control authority.
      if (
        session.mode !== (options.mode ?? "view") ||
        (session.mode === "view" ? Boolean(session.lease) : !session.lease)
      )
        throw new RemoteDesktopError("remote_desktop_protocol_invalid")
      transport = await interruptible(
        (deps.openStream ?? openRemoteDesktopStream)(host, session),
        signal,
        (late) => late.close()
      )
      if (stopped) {
        transport.close()
        throw abortError()
      }
      let pixels: NativeFrame | undefined
      const onFrame = (frame: NativeFrame) => {
        if (frame.encoding === "jpeg") pixels = frame
        else if (!pixels || pixels.width !== frame.width || pixels.height !== frame.height)
          throw new RemoteDesktopError("remote_desktop_frame_invalid")
        clearTimeout(firstFrame)
        // Header-only refreshes update the proof while retaining visible pixels.
        proof = { ...frame, jpeg: pixels!.jpeg }
        deliver(proof)
        flush()
      }
      const decoder = new NativeFrameDecoder(onFrame, session.inputReceipts ? settle : undefined)
      const send = ({ sequence, input }: (typeof queue)[number], frame: NativeFrame) => {
        const bytes = encodeNativeInput(
          { ...input, frameId: frame.frameId },
          session.inputReceipts ? sequence : undefined
        )
        usedFrame = frame.frameId
        if (session.inputReceipts) {
          const timer = setTimeout(
            () => settle({ sequence, status: "unknown" }),
            RECEIPT_TIMEOUT_MS
          )
          inFlight = { sequence, input, timer }
        } else conclude(input, { sequence, status: "accepted" })
        lastSent = input
        try {
          channel!.send(bytes)
        } catch (error) {
          // A wheel flush can run from a timer. Use the same teardown and
          // unknown receipt handling as an asynchronous transport failure.
          end(error)
        }
      }
      const flush = () => {
        if (!proof || usedFrame === proof.frameId || inFlight || cleaned || !channel) return
        const next = queue.shift()
        if (next) send(next, proof)
      }
      if (typeof transport.connection === "string") {
        const ws = (deps.socket ?? ((url) => new WebSocket(url, ["binary"])))(transport.connection)
        socket = ws
        channel = ws
        await interruptible(
          new Promise<void>((resolve, reject) => {
            ws.binaryType = "arraybuffer"
            ws.onmessage = receive
            ws.onopen = () => {
              ws.onopen = null
              resolve()
            }
            ws.onclose = () => reject(lost())
            ws.onerror = () => reject(lost())
          }),
          signal,
          () => undefined
        )
      } else channel = transport.connection
      function receive(event: MessageEvent) {
        try {
          if (!(event.data instanceof ArrayBuffer))
            throw new RemoteDesktopError("remote_desktop_protocol_invalid")
          decoder.push(new Uint8Array(event.data))
        } catch (error) {
          end(error)
        }
      }
      if (stopped) throw abortError()
      channel.binaryType = "arraybuffer"
      channel.onmessage = receive
      channel.onclose = () => {
        try {
          decoder.finish()
          end(lost())
        } catch (error) {
          end(error)
        }
      }
      channel.onerror = () => end(lost())
      // Renewals alone would keep control of a desktop nobody can see.
      if (!proof)
        firstFrame = setTimeout(
          () => end(new RemoteDesktopError("remote_desktop_native_timeout")),
          NATIVE_OPEN_TIMEOUT_MS
        )
      let renewing = false
      renewTimer = setInterval(() => {
        if (renewing || stopped) return
        renewing = true
        void (deps.renewSession ?? renewRemoteDesktopSession)(host, session.sessionId)
          .catch((error: unknown) => end(error))
          .finally(() => {
            renewing = false
          })
      }, REMOTE_DESKTOP_RENEW_MS)
      const flushWheel = () => {
        const gesture = wheel
        wheel = undefined
        if (!gesture || cleaned || stopped) return
        clearTimeout(gesture.timer)
        const { point, dx, dy, frame } = gesture
        if (dx || dy) submit({ point, action: { kind: "scroll", opts: { dx, dy } } }, frame)
      }
      const skip = (input: SequencedInput, status: "rejected" | "stale" | "busy") => {
        const result = { sequence: ++sequence, status }
        options.onInputResult?.(result)
        // The first press of a double click is still being carried out.
        const unfinished = inFlight !== undefined || (proof && usedFrame === proof.frameId)
        if (!(unfinished && repeatsClick(input, lastSent))) conclude(input, result)
      }
      const submit: LiveConnection["input"] = (input, observed) => {
        const { action, point } = input
        if (action.kind === "typeText" && typedTextBytes(action.text) > MAX_TYPED_TEXT_BYTES) {
          skip(input, "rejected")
          return
        }
        if (point != null || (action.kind !== "typeText" && action.kind !== "pressKey")) {
          // Pointer coordinates are never queued for a different frame. Identical
          // pixels with a new proof can still finish a long gesture.
          if (
            !observed ||
            !proof ||
            inFlight ||
            usedFrame === proof.frameId ||
            queue.length ||
            proof.jpeg !== observed.jpeg ||
            proof.fence !== observed.fence ||
            proof.width !== observed.width ||
            proof.height !== observed.height
          )
            skip(input, "stale")
          else send({ sequence: ++sequence, input }, proof)
          return
        }
        if (hold) {
          setHold({ ...hold, dropped: hold.dropped + 1 })
          return
        }
        const last = queue.at(-1)?.input.action
        if (
          action.kind === "typeText" &&
          last?.kind === "typeText" &&
          typedTextBytes(last.text + action.text) <= MAX_TYPED_TEXT_BYTES
        ) {
          last.text += action.text
          return
        }
        if (queue.length >= MAX_QUEUED_INPUTS) {
          skip(input, "busy")
          return
        }
        queue.push({ sequence: ++sequence, input: { ...input, action: { ...action } } })
        flush()
      }
      return {
        ended,
        close: cleanup,
        input(input, observed) {
          if (session.mode !== "control" || cleaned || stopped)
            throw new RemoteDesktopError("remote_desktop_forbidden")
          const { action, point } = input
          if (action.kind === "scroll" && point && observed) {
            if (
              wheel &&
              wheel.frame.jpeg === observed.jpeg &&
              Math.hypot(wheel.point.x - point.x, wheel.point.y - point.y) <= 4
            ) {
              wheel.dx += action.opts?.dx ?? 0
              wheel.dy += action.opts?.dy ?? 0
              return
            }
            flushWheel()
            wheel = {
              point,
              frame: observed,
              dx: action.opts?.dx ?? 0,
              dy: action.opts?.dy ?? 0,
              timer: setTimeout(flushWheel, 16),
            }
            return
          }
          flushWheel()
          submit(input, observed)
        },
        resumeTyping() {
          if (hold) setHold(undefined)
        },
      }
    } catch (error) {
      cleanup()
      throw error
    }
  }
  const delay = (ms: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener("abort", done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      signal.addEventListener("abort", done, { once: true })
      if (stopped) done()
    })
  try {
    live = await connect()
  } catch (error) {
    close()
    throw error
  }
  const first = live
  void (async () => {
    let current = first
    let attempt = 0
    while (!stopped) {
      const error = await current.ended
      latest = undefined
      current.close()
      if (stopped) return
      // A disconnected control session is never re-acquired automatically.
      if (options.mode === "control") {
        options.onControlLost?.(error)
        close()
        return
      }
      while (!stopped) {
        attempt += 1
        options.onReconnect?.(attempt, error)
        await delay(NATIVE_RECONNECT_MS[Math.min(attempt - 1, NATIVE_RECONNECT_MS.length - 1)]!)
        if (stopped) return
        try {
          current = await connect()
          live = current
          break
        } catch {
          /* Retry observation only. */
        }
      }
    }
  })().catch(close)
  let iterated = false
  return {
    close,
    input: (input, observed) => {
      if (stopped || !live) throw lost()
      live.input(input, observed)
    },
    resumeTyping: () => live?.resumeTyping(),
    [Symbol.asyncIterator]() {
      if (iterated) throw new Error("Native frame stream supports one consumer")
      iterated = true
      return {
        next: () => {
          if (stopped) return Promise.resolve({ done: true as const, value: undefined })
          if (latest) {
            const frame = latest
            latest = undefined
            return Promise.resolve({ done: false as const, value: frame })
          }
          return new Promise<IteratorResult<NativeFrame>>((resolve) => {
            pending = resolve
          })
        },
        return: async () => {
          close()
          return { done: true as const, value: undefined }
        },
      }
    },
  }
}
