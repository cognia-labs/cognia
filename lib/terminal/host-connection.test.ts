import { InMemoryTerminalHostConnection, WanTerminalHostConnection } from "./host-connection"
import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  makeTerminalFrame,
  TerminalFrameKind,
  type TerminalFrame,
} from "./protocol"

class FakeTerminalDataChannel extends EventTarget {
  readonly label = "cognia.terminal"
  readonly ordered = true
  readyState: RTCDataChannelState = "connecting"
  binaryType: BinaryType = "blob"
  sent: Uint8Array[] = []

  send(value: ArrayBuffer | ArrayBufferView): void {
    const bytes =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    this.sent.push(new Uint8Array(bytes))
  }

  open(): void {
    this.readyState = "open"
    this.dispatchEvent(new Event("open"))
  }

  receive(bytes: Uint8Array): void {
    this.dispatchEvent(new MessageEvent("message", { data: bytes.slice().buffer }))
  }

  close(): void {
    this.readyState = "closed"
    this.dispatchEvent(new Event("close"))
  }
}

describe("TerminalHostConnection", () => {
  it("preserves ordered binary frames through the in-memory adapter", async () => {
    const [client, host] = InMemoryTerminalHostConnection.pair()
    await Promise.all([client.open(), host.open()])
    const sequences: bigint[] = []
    host.onFrame((frame) => sequences.push(frame.sequence))

    await client.send(makeTerminalFrame(TerminalFrameKind.List, { sequence: BigInt(1) }))
    await client.send(makeTerminalFrame(TerminalFrameKind.List, { sequence: BigInt(2) }))
    await Promise.resolve()
    expect(sequences).toEqual([BigInt(1), BigInt(2)])
  })

  it("publishes connection state and refuses writes after close", async () => {
    const [client, host] = InMemoryTerminalHostConnection.pair()
    const states: string[] = []
    client.onState((state) => states.push(state))
    await Promise.all([client.open(), host.open()])
    await Promise.resolve()
    await client.close()
    await expect(client.send(makeTerminalFrame(TerminalFrameKind.List))).rejects.toThrow("not open")
    expect(states).toContain("connected")
    expect(states.at(-1)).toBe("closed")
  })

  it("carries canonical binary frames over the ordered WebRTC terminal channel", async () => {
    const channel = new FakeTerminalDataChannel()
    const connection = new WanTerminalHostConnection(channel as unknown as RTCDataChannel)
    const received: bigint[] = []
    connection.onFrame((frame) => received.push(frame.sequence))

    const opened = connection.open()
    channel.open()
    await opened
    await connection.send(makeTerminalFrame(TerminalFrameKind.List, { sequence: BigInt(7) }))
    expect(decodeTerminalFrame(channel.sent[0]).sequence).toBe(BigInt(7))

    channel.receive(channel.sent[0])
    expect(received).toEqual([BigInt(7)])
  })

  it("allocates request sequences across every session multiplexed on the WAN channel", () => {
    const channel = new FakeTerminalDataChannel()
    const connection = new WanTerminalHostConnection(channel as unknown as RTCDataChannel)
    expect(connection.nextSequence()).toBe(BigInt(1))
    expect(connection.nextSequence()).toBe(BigInt(2))
  })
})

describe("WanTerminalHostConnection C04 regressions", () => {
  it("C04: rejects immediately when the RTCDataChannel is already closed or closing", async () => {
    for (const state of ["closing", "closed"] as const) {
      const channel = {
        label: "cognia.terminal",
        ordered: true,
        readyState: state,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        send: jest.fn(),
        close: jest.fn(),
      }
      const conn = new WanTerminalHostConnection(channel as unknown as RTCDataChannel)
      await expect(conn.open()).rejects.toThrow(/closed/i)
    }
  })

  it("C04: rejects when a connecting channel closes before opening", async () => {
    const listeners = new Map<string, Set<() => void>>()
    const channel = {
      label: "cognia.terminal",
      ordered: true,
      readyState: "connecting",
      addEventListener: (event: string, cb: () => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set())
        listeners.get(event)!.add(cb)
      },
      removeEventListener: (event: string, cb: () => void) => {
        listeners.get(event)?.delete(cb)
      },
      send: jest.fn(),
      close: jest.fn(),
    }
    const conn = new WanTerminalHostConnection(channel as unknown as RTCDataChannel)
    const opening = conn.open()
    for (const cb of listeners.get("close") ?? []) cb()
    await expect(opening).rejects.toThrow(/closed before opening/i)
  })

  it("R10: reassembles oversized TerminalFrames split across multiple RelayMux chunks", async () => {
    const listeners = new Map<string, Set<(ev: unknown) => void>>()
    const channel = {
      label: "cognia.terminal",
      ordered: true,
      readyState: "open",
      binaryType: "arraybuffer",
      addEventListener: (event: string, cb: (ev: unknown) => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set())
        listeners.get(event)!.add(cb)
      },
      removeEventListener: (event: string, cb: (ev: unknown) => void) => {
        listeners.get(event)?.delete(cb)
      },
      send: jest.fn(),
      close: jest.fn(),
    }
    const conn = new WanTerminalHostConnection(channel as unknown as RTCDataChannel)
    const received: TerminalFrame[] = []
    conn.onFrame((f) => received.push(f))
    await conn.open()

    // Encode a 24 KiB snapshot frame and deliver it split across two 12 KiB RelayMux chunks.
    const bigPayload = new Uint8Array(24 * 1024).fill(0x41)
    const full = encodeTerminalFrame(
      makeTerminalFrame(TerminalFrameKind.SessionSnapshot, {
        sessionId: "00000000-0000-0000-0000-000000000001",
        sequence: BigInt(7),
        payload: bigPayload,
      })
    )
    const split = 12 * 1024
    const p1 = full.slice(0, split)
    const p2 = full.slice(split)
    for (const cb of listeners.get("message") ?? []) cb({ data: p1.buffer })
    expect(received).toHaveLength(0)
    for (const cb of listeners.get("message") ?? []) cb({ data: p2.buffer })
    expect(received).toHaveLength(1)
    expect(received[0]!.kind).toBe(TerminalFrameKind.SessionSnapshot)
    expect(received[0]!.payload.byteLength).toBe(24 * 1024)
  })
})
