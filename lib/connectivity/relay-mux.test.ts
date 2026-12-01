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
    hub.handleInbound({
      op: "data",
      streamId: rfb.streamId,
      seq: 0,
      text: true,
      b64: Buffer.from('{"type":"attached"}').toString("base64url"),
    })
    expect(received).toEqual(['{"type":"attached"}'])
    expect(sent.some((f) => f.op === "credit" && f.streamId === rfb.streamId)).toBe(true)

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
})
