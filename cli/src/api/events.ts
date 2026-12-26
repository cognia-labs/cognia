/** Non-TUI event lifecycle: authenticated WSS, bounded reconnect, explicit gaps. */
import { CompanionWorkerTransport } from "../worker/companion-worker-transport"
import type { FlowControlledWebSocket } from "../worker/companion-worker-transport"
import type { WorkerWebSocket } from "../worker/worker-connect"
import type { CommandOutcome, RequestOptions } from "./transport"

/** Mirrors the Host catalog: exact names or a trailing-* family prefix. */
export function channelMatches(pattern: string, channel: string): boolean {
  return pattern.endsWith("*") ? channel.startsWith(pattern.slice(0, -1)) : pattern === channel
}

export interface HostEvent {
  type: string
  seq: number
  payload: unknown
}

export interface WatchOptions extends RequestOptions {
  channels: string[]
  since?: number
  maxEvents?: number
  reconnects?: number
  /**
   * The position a later watch can resume from without missing anything: every
   * event up to it was taken by `onEvent`. Also reported once the stream is
   * ready, so a quiet watch still leaves a place to come back to.
   */
  onCursor?: (seq: number) => void
  /** The next event is handed over only after this settles. */
  onEvent: (event: HostEvent) => void | Promise<void>
}

type DeliveryStep = () => void | Promise<void>

/** A callback typed `void` may still return anything (`list.push(event)`). */
export function isPending(value: unknown): value is Promise<void> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === "function"
}

/**
 * Runs steps in the order they were pushed, holding the rest back while one
 * is still being taken by a slow reader. `held` / `free` let the owner stop
 * and restart whatever feeds it; a feed that cannot be stopped sets `limit`.
 */
export function deliveryQueue(options: {
  fail: (error: Error) => void
  held?: () => void
  free?: () => void
  limit?: number
}): { push: (step: DeliveryStep) => void; stop: () => void } {
  const steps: DeliveryStep[] = []
  let busy = false
  let stopped = false
  const fail = (error: unknown) => {
    if (stopped) return
    stopped = true
    options.fail(error instanceof Error ? error : new Error(String(error)))
  }
  const run = () => {
    while (!busy && !stopped && steps.length > 0) {
      try {
        const pending = steps.shift()!()
        if (!isPending(pending)) continue
        busy = true
        options.held?.()
        pending.then(() => {
          busy = false
          if (stopped) return
          options.free?.()
          run()
        }, fail)
      } catch (error) {
        fail(error)
      }
    }
  }
  return {
    push(step) {
      if (stopped) return
      if (options.limit !== undefined && steps.length >= options.limit)
        return fail(new Error("events arrived faster than they were read; resume from the cursor"))
      steps.push(step)
      run()
    },
    stop() {
      stopped = true
      steps.length = 0
    },
  }
}

export interface DirectEventsOptions {
  endpoint: string
  fingerprint?: string
  serviceToken?: string
  ticket?: () => Promise<CommandOutcome>
  socket?: (
    url: string,
    fingerprint?: string
  ) => WorkerWebSocket & Partial<Pick<FlowControlledWebSocket, "pause" | "resume">>
}

export async function directEvents(
  host: DirectEventsOptions,
  options: WatchOptions
): Promise<CommandOutcome> {
  const factory =
    host.socket ?? ((url, pin) => new CompanionWorkerTransport().openWebSocket(url, pin))
  let cursor = options.since
  let count = 0
  const deadline = Date.now() + (options.timeoutMs ?? 30000)
  let last: CommandOutcome = { ok: false, cause: "network", message: "event socket closed" }
  for (let attempt = 0; attempt <= (options.reconnects ?? 3); attempt++) {
    if (options.signal?.aborted || Date.now() >= deadline)
      return { ok: false, cause: "timeout", message: "event watch stopped or timed out" }
    const url = new URL(host.serviceToken ? "/internal/events" : "/ws/events", host.endpoint)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    url.searchParams.set("channels", options.channels.join(","))
    if (cursor !== undefined) url.searchParams.set("since", String(cursor))
    if (host.serviceToken) url.searchParams.set("token", host.serviceToken)
    else {
      const ticket = await host.ticket?.()
      if (!ticket?.ok)
        return ticket ?? { ok: false, cause: "auth", message: "event socket needs a device ticket" }
      const value = (ticket.result as { ticket?: unknown })?.ticket
      if (typeof value !== "string")
        return { ok: false, cause: "failed", message: "host returned an invalid event ticket" }
      url.searchParams.set("ticket", value)
    }
    last = await new Promise<CommandOutcome>((resolve) => {
      const socket = factory(url.toString(), host.fingerprint)
      let settled = false
      const finish = (outcome: CommandOutcome) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        options.signal?.removeEventListener("abort", abort)
        delivery.stop()
        socket.close()
        resolve(outcome)
      }
      const delivery = deliveryQueue({
        held: () => socket.pause?.(),
        free: () => socket.resume?.(),
        fail: (error) => finish({ ok: false, cause: "failed", message: error.message }),
      })
      const abort = () => finish({ ok: false, cause: "timeout", message: "event watch stopped" })
      const timer = setTimeout(
        () => finish({ ok: false, cause: "timeout", message: "event watch total timeout elapsed" }),
        Math.max(1, deadline - Date.now())
      )
      const frame = (value: unknown): void | Promise<void> => {
        if (!value || typeof value !== "object") throw new Error("invalid event frame")
        const event = value as Record<string, unknown>
        if (event.type === "ping") {
          socket.send(JSON.stringify({ type: "pong" }))
          return
        }
        if (event.type === "resync_required" || event.type === "subscribe_error") {
          finish({
            ok: false,
            cause: "refused",
            code: String(event.type),
            message:
              "event replay has a gap or its subscription was refused; refresh authoritative state",
            problem: event,
          })
          return
        }
        if (event.type === "subscribed") {
          if (Array.isArray(event.rejected) && event.rejected.length)
            finish({
              ok: false,
              cause: "refused",
              message: "host refused event channels",
              problem: event,
            })
          return
        }
        if (event.type === "stream_ready") {
          if (Number.isSafeInteger(event.cursor) && (event.cursor as number) >= 0) {
            cursor = Math.max(cursor ?? 0, event.cursor as number)
            options.onCursor?.(cursor)
          }
          return
        }
        if (
          !Number.isSafeInteger(event.seq) ||
          (event.seq as number) < 0 ||
          typeof event.type !== "string"
        )
          throw new Error("invalid event sequence or channel")
        if (
          (cursor !== undefined && (event.seq as number) <= cursor) ||
          !options.channels.some((channel) => channelMatches(channel, event.type as string))
        )
          return
        const taken = () => {
          cursor = event.seq as number
          options.onCursor?.(cursor)
          count++
          if (options.maxEvents !== undefined && count >= options.maxEvents)
            finish({ ok: true, result: { cursor, count } })
        }
        const pending = options.onEvent({
          type: event.type,
          seq: event.seq as number,
          payload: event.payload,
        })
        return isPending(pending) ? pending.then(taken) : taken()
      }
      const receive = (value: unknown): void => {
        const batch = value as { type?: unknown; frames?: unknown } | null
        if (batch?.type !== "event_batch") return delivery.push(() => frame(value))
        if (!Array.isArray(batch.frames)) throw new Error("invalid event batch")
        batch.frames.forEach(receive)
      }
      socket.addEventListener("message", (event) => {
        try {
          receive(JSON.parse(String(event.data)))
        } catch (error) {
          delivery.push(() => {
            throw error instanceof Error ? error : new Error("invalid event frame")
          })
        }
      })
      socket.addEventListener("open", () =>
        socket.send(
          JSON.stringify({ type: "subscribe", mode: "replace", channels: options.channels })
        )
      )
      // Queued like the events before it: those still waiting for the reader
      // are delivered first, and the reconnect resumes after them.
      const lost = (message: string) => () =>
        delivery.push(() => finish({ ok: false, cause: "network", message }))
      socket.addEventListener("close", lost("event socket disconnected"))
      socket.addEventListener("error", lost("event socket failed"))
      options.signal?.addEventListener("abort", abort, { once: true })
      if (options.signal?.aborted) abort()
    })
    if (last.ok || last.cause !== "network") return last
    if (attempt < (options.reconnects ?? 3))
      await new Promise<void>((resolve) => {
        const timer = setTimeout(
          done,
          Math.min(250 * 2 ** attempt, Math.max(0, deadline - Date.now()))
        )
        function done() {
          clearTimeout(timer)
          options.signal?.removeEventListener("abort", done)
          resolve()
        }
        options.signal?.addEventListener("abort", done, { once: true })
      })
  }
  return last
}
