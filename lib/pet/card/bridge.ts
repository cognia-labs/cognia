// Both ends of the pet card bridge's channel (`protocol.ts`): request and
// answer correlation, the per-request timeout, and the main side's `ready`
// announcement. What a request does is the main window's service
// (`service.ts`); what the card does with an answer is its connection hook.
//
// Both sides degrade to inert ends without `BroadcastChannel` (SSR, old
// runtimes): the card's requests then fail at once with `unavailable` instead
// of waiting out a timeout nobody will answer.

import {
  decodePetCardReply,
  decodePetCardRequestMessage,
  PET_CARD_CHANNEL,
  PET_CARD_REQUEST_TIMEOUT_MS,
  PET_CARD_SOURCE,
  type PetCardError,
  type PetCardEvent,
  type PetCardMessage,
  type PetCardRequest,
  type PetCardRequestKind,
  type PetCardRequestMap,
  type PetCardResult,
} from "./protocol"

/** Minimal `BroadcastChannel` surface for DI in tests. */
export interface PetCardChannelLike {
  postMessage(message: unknown): void
  close(): void
  onmessage: ((event: { data: unknown }) => void) | null
}

function openChannel(provided?: PetCardChannelLike): PetCardChannelLike | null {
  if (provided) return provided
  if (typeof BroadcastChannel === "undefined") return null
  return new BroadcastChannel(PET_CARD_CHANNEL) as unknown as PetCardChannelLike
}

/** Why a card request did not produce a value. */
export type PetCardFailure = PetCardError | "timeout" | "disposed"

export class PetCardBridgeError extends Error {
  readonly code: PetCardFailure
  /** The transcript protocol's code, on a `transcript` failure. */
  readonly detail?: string
  constructor(code: PetCardFailure, detail?: string) {
    super(`pet card request failed: ${detail ?? code}`)
    this.name = "PetCardBridgeError"
    this.code = code
    if (detail !== undefined) this.detail = detail
  }
}

export function petCardFailureOf(error: unknown): PetCardFailure {
  return error instanceof PetCardBridgeError ? error.code : "failed"
}

// ── Main window ─────────────────────────────────────────────────────────────

export type PetCardAnswer =
  { ok: true; value: unknown } | { ok: false; error: PetCardError; code?: string }

export interface MainCardBridge {
  emit(event: PetCardEvent): void
  dispose(): void
}

export interface MainCardBridgeDeps {
  channel?: PetCardChannelLike
  /** Run one decoded request. Never rejects: a throw answers `failed`. */
  handle(request: PetCardRequest): Promise<PetCardAnswer>
}

/** The main window's end. Announces `ready` on start so a waiting card asks again. */
export function startMainCardBridge(deps: MainCardBridgeDeps): MainCardBridge {
  const channel = openChannel(deps.channel)
  if (!channel) return { emit: () => {}, dispose: () => {} }
  let disposed = false
  const post = (message: PetCardMessage) => {
    if (!disposed) channel.postMessage(message)
  }
  const answer = (requestId: string, result: PetCardAnswer) =>
    post({ v: 1, t: "result", requestId, ...result } as PetCardMessage)

  channel.onmessage = (event) => {
    const data = event.data as { t?: unknown; request?: { requestId?: unknown; source?: unknown } }
    if (data?.t !== "request") return
    const request = decodePetCardRequestMessage(event.data)
    if (!request) {
      // A malformed request from the card still gets an answer, so the card
      // shows its error now instead of after the timeout. One from any other
      // source gets none.
      const requestId = data.request?.requestId
      if (
        data.request?.source === PET_CARD_SOURCE &&
        typeof requestId === "string" &&
        requestId.length > 0 &&
        requestId.length <= 512
      ) {
        answer(requestId, { ok: false, error: "failed" })
      }
      return
    }
    void deps.handle(request).then(
      (result) => answer(request.requestId, result),
      () => answer(request.requestId, { ok: false, error: "failed" })
    )
  }
  post({ v: 1, t: "event", event: "ready" })
  return {
    emit: (event) => post({ v: 1, t: "event", ...event } as PetCardMessage),
    dispose: () => {
      disposed = true
      channel.onmessage = null
      channel.close()
    },
  }
}

// ── Card window ─────────────────────────────────────────────────────────────

export interface CardBridge {
  request<K extends PetCardRequestKind>(
    kind: K,
    body: PetCardRequestMap[K]["body"],
    /** `timeoutMs` for an answer that waits on real work (a transcript). */
    options?: { requestId?: string; timeoutMs?: number }
  ): Promise<PetCardRequestMap[K]["value"]>
  dispose(): void
}

export interface CardBridgeDeps {
  channel?: PetCardChannelLike
  onEvent(event: PetCardEvent): void
  timeoutMs?: number
  newId?: () => string
}

function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/** The card window's end. */
export function connectCardBridge(deps: CardBridgeDeps): CardBridge {
  const channel = openChannel(deps.channel)
  if (!channel) {
    return {
      request: () => Promise.reject(new PetCardBridgeError("unavailable")),
      dispose: () => {},
    }
  }
  const timeoutMs = deps.timeoutMs ?? PET_CARD_REQUEST_TIMEOUT_MS
  const newId = deps.newId ?? randomId
  const pending = new Map<
    string,
    {
      resolve(value: unknown): void
      reject(error: PetCardBridgeError): void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  let disposed = false

  channel.onmessage = (event) => {
    const message = decodePetCardReply(event.data)
    if (!message) return
    if (message.t === "event") {
      const { v: _v, t: _t, ...payload } = message
      deps.onEvent(payload as PetCardEvent)
      return
    }
    const waiter = pending.get(message.requestId)
    if (!waiter) return
    pending.delete(message.requestId)
    clearTimeout(waiter.timer)
    const result = message as PetCardResult
    if (result.ok) waiter.resolve(result.value)
    else waiter.reject(new PetCardBridgeError(result.error, result.code))
  }

  return {
    request(kind, body, options) {
      if (disposed) return Promise.reject(new PetCardBridgeError("disposed"))
      const requestId = options?.requestId ?? newId()
      // A retry reuses its id: the main window answers a repeated id from its
      // record instead of acting twice. Drop the old waiter so its timeout
      // cannot reject the retry.
      const previous = pending.get(requestId)
      if (previous) {
        clearTimeout(previous.timer)
        pending.delete(requestId)
        previous.reject(new PetCardBridgeError("disposed"))
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId)
          reject(new PetCardBridgeError("timeout"))
        }, options?.timeoutMs ?? timeoutMs)
        pending.set(requestId, {
          resolve: resolve as (value: unknown) => void,
          reject,
          timer,
        })
        channel.postMessage({
          v: 1,
          t: "request",
          request: { ...body, requestId, source: PET_CARD_SOURCE, kind } as PetCardRequest,
        } satisfies PetCardMessage)
      })
    },
    dispose() {
      disposed = true
      for (const [, waiter] of pending) {
        clearTimeout(waiter.timer)
        waiter.reject(new PetCardBridgeError("disposed"))
      }
      pending.clear()
      channel.onmessage = null
      channel.close()
    },
  }
}
