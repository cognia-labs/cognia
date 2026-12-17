import {
  RELAY_MUX_MAX_STREAMS,
  RELAY_MUX_RFB_FPS_CAP,
  RelayMuxHub,
  type RelayMuxFrame,
} from "./relay-mux"

describe("RelayMuxHub (D2.1)", () => {
  it("multiplexes terminal and degraded RFB streams with credit flow control", async () => {
    const sent: RelayMuxFrame[] = []
    const hub = new RelayMuxHub(async (frame) => {
      sent.push(frame)
    })

    const term = hub.openChannel("cognia.terminal", 10)
    const rfb = hub.openChannel("cognia.rfb", 64)
    expect(term.degradedRfb).toBe(false)
    expect(rfb.degradedRfb).toBe(true)
    expect(rfb.rfbFpsCap).toBe(RELAY_MUX_RFB_FPS_CAP)
    expect(hub.activeStreamCount).toBe(2)

    // Send 8 bytes (fits 10-byte window), then 6 bytes (waits for credit).
    term.send(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))
    term.send(new Uint8Array([9, 10, 11, 12, 13, 14]))
    await Promise.resolve()

    const dataFramesBefore = sent.filter((f) => f.op === "data" && f.streamId === term.streamId)
    expect(dataFramesBefore).toHaveLength(1)
    expect(dataFramesBefore[0]).toMatchObject({
      op: "data",
      streamId: term.streamId,
      raw: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
    })
    expect((dataFramesBefore[0] as { b64?: string }).b64).toBeUndefined()
    expect(term.bufferedAmount).toBe(6)

    // Peer sends credit -> queued chunk flushes.
    hub.handleInbound({ op: "credit", streamId: term.streamId, bytes: 32 })
    await Promise.resolve()
    const dataFramesAfter = sent.filter((f) => f.op === "data" && f.streamId === term.streamId)
    expect(dataFramesAfter).toHaveLength(2)
    expect(term.bufferedAmount).toBe(0)

    // Inbound message delivers payload and replenishes peer credit.
    const received: string[] = []
    rfb.onmessage = (ev) => {
      received.push(String(ev.data))
    }
    // Send two chunks totalling >= half of the 64-byte window (32 B) -> emits one batched credit.
    hub.handleInbound({
      op: "data",
      streamId: rfb.streamId,
      seq: 0,
      text: true,
      b64: Buffer.from('{"type":"attached"}').toString("base64url"),
    })
    hub.handleInbound({
      op: "data",
      streamId: rfb.streamId,
      seq: 1,
      text: true,
      b64: Buffer.from('{"type":"attached"}').toString("base64url"),
    })
    expect(received).toEqual(['{"type":"attached"}', '{"type":"attached"}'])
    const credits = sent.filter((f) => f.op === "credit" && f.streamId === rfb.streamId)
    expect(credits).toEqual([{ op: "credit", streamId: rfb.streamId, bytes: 38 }])

    hub.closeAll()
    expect(hub.activeStreamCount).toBe(0)
    expect(term.readyState).toBe("closed")
  })

  it("refuses opening beyond RELAY_MUX_MAX_STREAMS", () => {
    const hub = new RelayMuxHub(async () => undefined)
    for (let i = 0; i < RELAY_MUX_MAX_STREAMS; i += 1) {
      hub.openChannel("cognia.worker")
    }
    expect(() => hub.openChannel("cognia.terminal")).toThrow(/stream limit/)
  })

  it("batches inbound credit frames and flushes trailing bytes on the 100ms timer", async () => {
    jest.useFakeTimers()
    try {
      const sent: RelayMuxFrame[] = []
      const hub = new RelayMuxHub(async (frame) => {
        sent.push(frame)
      })
      const ch = hub.openChannel("cognia.terminal", 100)
      hub.handleInbound({
        op: "data",
        streamId: ch.streamId,
        seq: 0,
        b64: Buffer.from("0123456789").toString("base64url"),
      })
      // 10 B < 50 B half-window threshold -> not flushed synchronously.
      expect(sent.filter((f) => f.op === "credit")).toHaveLength(0)

      jest.advanceTimersByTime(100)
      await Promise.resolve()
      expect(sent.filter((f) => f.op === "credit")).toEqual([
        { op: "credit", streamId: ch.streamId, bytes: 10 },
      ])
      hub.closeAll()
    } finally {
      jest.useRealTimers()
    }
  })

  it("accepts zero-Base64 raw Uint8Array inbound data directly without base64 decode", () => {
    const hub = new RelayMuxHub(async () => undefined)
    const ch = hub.openChannel("cognia.terminal", 1024)
    const received: ArrayBuffer[] = []
    ch.onmessage = (ev) => {
      received.push(ev.data as ArrayBuffer)
    }
    const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef])
    hub.handleInbound({
      op: "data",
      streamId: ch.streamId,
      seq: 0,
      raw: payload,
    })
    expect(received).toHaveLength(1)
    expect(new Uint8Array(received[0]!)).toEqual(payload)
    hub.closeAll()
  })

  it("chunks payloads to fit small initialWindow, isolates throwing onmessage without losing credit, and guards Open.window", async () => {
    const sent: RelayMuxFrame[] = []
    const hub = new RelayMuxHub(async (frame) => {
      sent.push(frame)
    })

    // Small custom window (1024 B < 32 KiB) must slice to 1024 B instead of stalling.
    const small = hub.openChannel("cognia.terminal", 1024)
    small.send(new Uint8Array(2048).fill(0x55))
    await Promise.resolve()
    const firstBatch = sent.filter((f) => f.op === "data" && f.streamId === small.streamId)
    expect(firstBatch).toHaveLength(1)
    expect(small.bufferedAmount).toBe(1024)

    // Throwing onmessage handler must still replenish flow-control credit.
    small.onmessage = () => {
      throw new Error("handler boom")
    }
    hub.handleInbound({
      op: "data",
      streamId: small.streamId,
      seq: 0,
      raw: new Uint8Array(600),
    })
    expect(sent.filter((f) => f.op === "credit" && f.streamId === small.streamId)).toEqual([
      { op: "credit", streamId: small.streamId, bytes: 600 },
    ])

    // Remote Open with invalid window=0 is closed cleanly; duplicate Open does not close live stream.
    hub.handleInbound({ op: "open", streamId: 2, channel: "cognia.terminal", window: 0 })
    expect(sent).toContainEqual({ op: "close", streamId: 2, reason: "invalid_window" })

    const closeCountBefore = sent.filter((f) => f.op === "close").length
    hub.handleInbound({ op: "open", streamId: small.streamId, channel: "cognia.terminal" })
    expect(sent.filter((f) => f.op === "close")).toHaveLength(closeCountBefore)
    expect(small.readyState).toBe("open")
    hub.closeAll()
  })

  it("enforces the 1 MiB outbound backpressure cap and drops out-of-order inbound seq frames", () => {
    const sent: RelayMuxFrame[] = []
    const hub = new RelayMuxHub(async (frame) => {
      sent.push(frame)
    })
    const ch = hub.openChannel("cognia.terminal")
    const received: string[] = []
    ch.addEventListener("message", (ev) => received.push(String((ev as MessageEvent).data)))

    // Out-of-order / duplicate inbound seq frames are ignored
    hub.handleInbound({ op: "data", streamId: ch.streamId, seq: 1, text: true, b64: "b2s" })
    hub.handleInbound({ op: "data", streamId: ch.streamId, seq: 1, text: true, b64: "ZHVw" })
    hub.handleInbound({ op: "data", streamId: ch.streamId, seq: 0, text: true, b64: "b2xk" })
    expect(received).toEqual(["ok"])

    // Pushing past the 1 MiB outbound buffer ceiling throws a backpressure error
    const chunk = new Uint8Array(64 * 1024)
    expect(() => {
      for (let i = 0; i < 32; i++) ch.send(chunk)
    }).toThrow(/backpressure limit/)
    hub.closeAll()
  })
})
