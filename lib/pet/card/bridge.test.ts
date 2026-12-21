import {
  connectCardBridge,
  PetCardBridgeError,
  petCardFailureOf,
  startMainCardBridge,
  type PetCardChannelLike,
} from "./bridge"
import { PET_CARD_SOURCE, type PetCardEvent } from "./protocol"

/** Two ends of one broadcast channel: a post reaches the other end, never itself. */
function channelPair(): [
  PetCardChannelLike & { sent: unknown[] },
  PetCardChannelLike & { sent: unknown[] },
] {
  const make = () => ({
    sent: [] as unknown[],
    onmessage: null as ((event: { data: unknown }) => void) | null,
    closed: false,
    postMessage(message: unknown) {
      this.sent.push(message)
      const peer = this === a ? b : a
      const copy = structuredClone(message)
      queueMicrotask(() => peer.onmessage?.({ data: copy }))
    },
    close() {
      this.closed = true
    },
  })
  const a = make()
  const b = make()
  return [a, b]
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("pet card bridge", () => {
  it("answers a card request with the main side's value", async () => {
    const [main, card] = channelPair()
    const handle = jest.fn(async () => ({ ok: true as const, value: { held: true } }))
    const server = startMainCardBridge({ channel: main, handle })
    const events: PetCardEvent[] = []
    const client = connectCardBridge({ channel: card, onEvent: (event) => events.push(event) })
    await expect(client.request("presence", {})).resolves.toEqual({ held: true })
    expect(handle).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "presence", source: PET_CARD_SOURCE })
    )
    client.dispose()
    server.dispose()
  })

  it("announces ready on start and forwards events", async () => {
    const [main, card] = channelPair()
    const events: PetCardEvent[] = []
    connectCardBridge({ channel: card, onEvent: (event) => events.push(event) })
    const server = startMainCardBridge({
      channel: main,
      handle: async () => ({ ok: true, value: null }),
    })
    server.emit({ event: "conversation-changed", conversationId: "c2" })
    await flush()
    expect(events).toEqual([
      { event: "ready" },
      { event: "conversation-changed", conversationId: "c2" },
    ])
  })

  it("rejects with the main side's error, carrying a transcript code", async () => {
    const [main, card] = channelPair()
    startMainCardBridge({
      channel: main,
      handle: async () => ({ ok: false, error: "transcript", code: "TRANSCRIPT_STALE" }),
    })
    const client = connectCardBridge({ channel: card, onEvent: () => {} })
    const failure = await client
      .request("timeline", { conversationId: "c" })
      .catch((error) => error)
    expect(failure).toBeInstanceOf(PetCardBridgeError)
    expect(failure.code).toBe("transcript")
    expect(failure.detail).toBe("TRANSCRIPT_STALE")
    expect(petCardFailureOf(failure)).toBe("transcript")
    expect(petCardFailureOf(new Error("x"))).toBe("failed")
  })

  it("answers failed when the handler throws, and when the card's request is malformed", async () => {
    const [main, card] = channelPair()
    startMainCardBridge({
      channel: main,
      handle: async () => {
        throw new Error("boom")
      },
    })
    const client = connectCardBridge({ channel: card, onEvent: () => {} })
    await expect(client.request("snapshot", {})).rejects.toMatchObject({ code: "failed" })
    card.postMessage({
      v: 1,
      t: "request",
      request: { requestId: "bad", source: PET_CARD_SOURCE, kind: "nope" },
    })
    await flush()
    expect(main.sent).toContainEqual({
      v: 1,
      t: "result",
      requestId: "bad",
      ok: false,
      error: "failed",
    })
  })

  it("never answers a request from another source", async () => {
    const [main, card] = channelPair()
    const handle = jest.fn(async () => ({ ok: true as const, value: 1 }))
    startMainCardBridge({ channel: main, handle })
    card.postMessage({
      v: 1,
      t: "request",
      request: { requestId: "x", source: "pet", kind: "snapshot" },
    })
    await flush()
    expect(handle).not.toHaveBeenCalled()
    expect(main.sent.filter((message) => (message as { t: string }).t === "result")).toEqual([])
  })

  it("times out a request nobody answers", async () => {
    jest.useFakeTimers()
    try {
      const [, card] = channelPair()
      const client = connectCardBridge({ channel: card, onEvent: () => {}, timeoutMs: 1000 })
      const pending = client.request("snapshot", {})
      jest.advanceTimersByTime(1000)
      await expect(pending).rejects.toMatchObject({ code: "timeout" })
    } finally {
      jest.useRealTimers()
    }
  })

  it("lets a retry reuse its request id and drops the first waiter", async () => {
    const [main, card] = channelPair()
    let calls = 0
    startMainCardBridge({
      channel: main,
      handle: async () => ({ ok: true, value: ++calls }),
    })
    const client = connectCardBridge({ channel: card, onEvent: () => {} })
    const first = client.request("snapshot", {}, { requestId: "same" })
    const second = client.request("snapshot", {}, { requestId: "same" })
    await expect(first).rejects.toMatchObject({ code: "disposed" })
    await expect(second).resolves.toBeGreaterThan(0)
  })

  it("rejects pending requests on dispose and refuses new ones", async () => {
    const [, card] = channelPair()
    const client = connectCardBridge({ channel: card, onEvent: () => {} })
    const pending = client.request("snapshot", {})
    client.dispose()
    await expect(pending).rejects.toMatchObject({ code: "disposed" })
    await expect(client.request("snapshot", {})).rejects.toMatchObject({ code: "disposed" })
    expect((card as unknown as { closed: boolean }).closed).toBe(true)
  })

  it("is inert without BroadcastChannel", async () => {
    const original = globalThis.BroadcastChannel
    // @ts-expect-error -- simulate a runtime without BroadcastChannel
    delete globalThis.BroadcastChannel
    try {
      const client = connectCardBridge({ onEvent: () => {} })
      await expect(client.request("snapshot", {})).rejects.toMatchObject({ code: "unavailable" })
      const server = startMainCardBridge({ handle: async () => ({ ok: true, value: 1 }) })
      expect(() => server.emit({ event: "ready" })).not.toThrow()
      server.dispose()
    } finally {
      globalThis.BroadcastChannel = original
    }
  })
})
