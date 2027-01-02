/**
 * TransportRtc unit tests — mocks `RTCPeerConnection` and `SignalingClient`
 * so the negotiation/RPC/event paths are exercised deterministically.
 */

import {
  DC_LIVENESS_PING_KIND,
  DC_LIVENESS_PONG_KIND,
  parseRelayQuotaRetryAfterMs,
  RELAY_QUOTA_EXCEEDED_CODE,
  RtcRelayQuotaError,
  P2P_RETRY_BACKOFF_MS,
  RECONNECT_BACKOFF_MS,
  RTC_CLOSE_REASON_RESTART_WITHOUT_PEER,
  RtcCarrierError,
  RtcCatalogUnsupportedError,
  RTC_CATALOG_METHOD,
  TransportRtc,
  type RtcMessage,
  type RtcResponse,
} from "./transport-rtc"
import type {
  Envelope,
  PeerRole,
  PeerSnapshot,
  RtcAnswerBody,
  RtcIceBody,
  SignalingClient,
} from "@/lib/signaling"
import { remoteEventResyncCoordinator } from "./resync-coordinator"
import { encodeRtcLogicalMessage, RtcChunkReassembler } from "./datachannel-framing"

const ROOM_DESCRIPTOR = {
  roomId: "room-1",
  roomNonce: "nonce",
  desktopSigningKey: "desktop-key",
  mobileSigningKey: "mobile-key",
  notAfter: Number.MAX_SAFE_INTEGER,
}
const SIGNALING_PRIVATE_KEY = {} as CryptoKey

// ---------------------------------------------------------------------------
// Mock SignalingClient
// ---------------------------------------------------------------------------

type Listeners = {
  state: Set<(s: string) => void>
  subscribed: Set<(p: { peers: PeerSnapshot[] }) => void>
  envelope: Set<(p: { fromRole: PeerRole; envelope: Envelope }) => void>
  error: Set<(p: { code: string; message: string }) => void>
  peerJoined: Set<(r: PeerRole) => void>
  peerLeft: Set<(r: PeerRole) => void>
}

const DESKTOP_PRESENT: PeerSnapshot[] = [
  {
    proof: {
      roomId: "room-1",
      role: "desktop",
      sessionId: "desktop-session",
      epoch: "desktop-epoch",
      issuedAt: 0,
      challenge: "challenge",
      ecdhPublicKey: "key",
      signature: "signature",
    },
    joinedAtMs: 0,
  },
]

class FakeSignaling {
  readonly sent: Array<{ kind: string; body: unknown }> = []
  readonly listeners: Listeners = {
    state: new Set(),
    subscribed: new Set(),
    envelope: new Set(),
    error: new Set(),
    peerJoined: new Set(),
    peerLeft: new Set(),
  }
  closed = false
  sendError: Error | null = null

  /**
   * Peers reported in the synthetic `subscribed` frame on connect(). Defaults
   * to a desktop already in the room, mirroring the common case (desktop
   * signaling client subscribes at boot). Cold-start-race tests set `[]` and
   * then drive `emitPeerJoined("desktop")` to prove the F1 wait behaviour.
   */
  peersOnSubscribe: PeerSnapshot[] = DESKTOP_PRESENT

  on<K extends keyof Listeners>(
    event: K,
    listener: (...args: Parameters<Parameters<Listeners[K]["add"]>[0]>) => void
  ): () => void {
    ;(this.listeners[event] as Set<unknown>).add(listener as unknown)
    return () => {
      ;(this.listeners[event] as Set<unknown>).delete(listener as unknown)
    }
  }
  connect(): void {
    // Synthetic subscribe once connect() is called: flip the WSS state AND
    // surface the room occupancy the way the real client does.
    queueMicrotask(() => {
      for (const l of this.listeners.state) l("subscribed")
      for (const l of this.listeners.subscribed) l({ peers: this.peersOnSubscribe })
    })
  }
  async send(kind: string, body: unknown): Promise<void> {
    this.sent.push({ kind, body })
    if (this.sendError) throw this.sendError
  }
  close(): void {
    this.closed = true
  }
  emitEnvelope(envelope: Envelope, fromRole: PeerRole = "desktop"): void {
    for (const l of this.listeners.envelope) l({ fromRole, envelope })
  }
  emitError(code: string, message = ""): void {
    for (const l of this.listeners.error) l({ code, message })
  }
  emitPeerJoined(role: PeerRole = "desktop"): void {
    for (const l of this.listeners.peerJoined) l(role)
  }
  emitPeerLeft(role: PeerRole = "desktop"): void {
    for (const l of this.listeners.peerLeft) l(role)
  }
}

// ---------------------------------------------------------------------------
// Mock RTCPeerConnection / RTCDataChannel
// ---------------------------------------------------------------------------

class FakeDataChannel {
  readyState: "connecting" | "open" | "closing" | "closed" = "connecting"
  readonly ordered = true
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  binaryType: BinaryType = "blob"
  readonly sent: string[] = []
  constructor(public label: string) {}
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.readyState = "closed"
    this.onclose?.()
  }
  open(): void {
    this.readyState = "open"
    this.onopen?.()
  }
  push(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent)
  }
  pushBinary(data: ArrayBuffer): void {
    this.onmessage?.({ data } as MessageEvent)
  }
}

class FakePeerConnection {
  iceConnectionState: RTCIceConnectionState = "new"
  connectionState: RTCPeerConnectionState = "new"
  onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null
  oniceconnectionstatechange: (() => void) | null = null
  onconnectionstatechange: (() => void) | null = null

  channels: FakeDataChannel[] = []
  remoteDescription: RTCSessionDescriptionInit | null = null
  iceCandidates: RTCIceCandidateInit[] = []
  /** Stats entries injected by tests for `getSelectedCandidateKind`. */
  statsEntries: Array<Record<string, unknown>> = []
  configuration: RTCConfiguration | undefined
  /** Set to true to make `getStats()` reject. */
  statsThrows = false

  createDataChannel(label: string): FakeDataChannel {
    const dc = new FakeDataChannel(label)
    this.channels.push(dc)
    return dc as unknown as FakeDataChannel
  }

  /** Options passed to each createOffer call (tests assert ICE restart). */
  offerOptions: Array<RTCOfferOptions | undefined> = []
  async createOffer(options?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    this.offerOptions.push(options)
    return { type: "offer", sdp: "v=0\r\nmock-offer" }
  }
  async setLocalDescription(_d: RTCSessionDescriptionInit): Promise<void> {}
  async setRemoteDescription(d: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = d
  }
  async addIceCandidate(c: RTCIceCandidateInit): Promise<void> {
    this.iceCandidates.push(c)
  }
  async getStats(): Promise<RTCStatsReport> {
    if (this.statsThrows) throw new Error("getStats failed")
    const entries = this.statsEntries
    return {
      forEach(cb: (value: Record<string, unknown>, key: string) => void): void {
        for (const e of entries) cb(e, String(e.id ?? ""))
      },
    } as unknown as RTCStatsReport
  }
  setConfiguration(configuration: RTCConfiguration): void {
    this.configuration = configuration
  }
  close(): void {
    this.connectionState = "closed"
  }
  fireIceCandidate(candidate: RTCIceCandidateInit | null): void {
    const event = {
      candidate: candidate ? ({ toJSON: () => candidate } as unknown as RTCIceCandidate) : null,
    } as RTCPeerConnectionIceEvent
    this.onicecandidate?.(event)
  }
  setIceState(s: RTCIceConnectionState): void {
    this.iceConnectionState = s
    this.oniceconnectionstatechange?.()
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const activeRtcs = new Set<TransportRtc>()

afterEach(() => {
  for (const rtc of activeRtcs) rtc.close()
  activeRtcs.clear()
})

function envelope(kind: Envelope["kind"], body: unknown, seq = 1): Envelope {
  return {
    roomId: "room-1",
    senderRole: "desktop",
    sessionId: "desktop-session",
    epoch: "desktop-epoch",
    seq,
    issuedAt: Date.now(),
    kind,
    body,
  }
}

function makeRtc(overrides: Partial<ConstructorParameters<typeof TransportRtc>[0]> = {}) {
  const sig = new FakeSignaling()
  const pcs: FakePeerConnection[] = []
  const rtc = new TransportRtc({
    signalingUrl: "wss://signaling.test/signaling",
    rendezvousId: "room-1",
    signalingRoomDescriptor: ROOM_DESCRIPTOR,
    signalingPrivateKey: SIGNALING_PRIVATE_KEY,
    deviceId: "dev-1",
    role: "mobile",
    peerConnectionFactory: () => {
      const pc = new FakePeerConnection()
      pcs.push(pc)
      return pc as unknown as RTCPeerConnection
    },
    signalingClientFactory: () => sig as unknown as SignalingClient,
    ...overrides,
  })
  activeRtcs.add(rtc)
  return { rtc, sig, pcs }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

function binaryFrame(id: string, index: number, total: number, payload: number[]) {
  const frame = new ArrayBuffer(48 + payload.length)
  new Uint8Array(frame).set([0x43, 0x47, 0x4d, 0x31])
  new Uint8Array(frame).set(new TextEncoder().encode(id), 4)
  new DataView(frame).setUint32(40, index)
  new DataView(frame).setUint32(44, total)
  new Uint8Array(frame).set(payload, 48)
  return frame
}

describe("TransportRtc", () => {
  it("performs SDP/ICE exchange and opens the DataChannel", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()

    // Let the FakeSignaling fire `state=subscribed` → startNegotiation.
    await new Promise((r) => setTimeout(r, 5))
    expect(pcs.length).toBe(1)
    expect(sig.sent.some((m) => m.kind === "rtc:offer")).toBe(true)

    // Server replies with an answer + ICE candidate.
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "v=0\r\nmock-answer" } as RtcAnswerBody))
    sig.emitEnvelope(envelope("rtc:ice", { candidate: { candidate: "" } } as RtcIceBody))
    await new Promise((r) => setTimeout(r, 5))
    expect(pcs[0].remoteDescription?.sdp).toBe("v=0\r\nmock-answer")
    expect(pcs[0].iceCandidates).toHaveLength(1)

    // DataChannel opens → connect resolves.
    pcs[0].channels[0].open()
    await connect
    expect(rtc.getState()).toBe("open")
  })

  it("handles a rejected fire-and-forget ICE send without an unhandled rejection", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const { rtc, sig, pcs } = makeRtc()
    void rtc.connect().catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 5))
    sig.sendError = new Error("queue full")

    pcs[0].fireIceCandidate({ candidate: "candidate:1 1 udp 1 127.0.0.1 9 typ host" })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("TransportRtc: failed to queue local ICE candidate"),
      expect.objectContaining({
        error: expect.objectContaining({ message: sig.sendError.message }),
      })
    )
    warn.mockRestore()
  })

  it("negotiates a separate ordered terminal channel with the canonical label", async () => {
    const { rtc, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 5))

    expect(pcs[0].channels.map((channel) => channel.label)).toEqual([
      "cognia.signaling",
      "cognia.terminal",
    ])
    expect(rtc.getTerminalDataChannel()).toBe(pcs[0].channels[1])

    pcs[0].channels[0].open()
    await connect
  })

  // ADR-0021 F1 — cold-start race. Before the fix, the mobile sent its offer
  // the instant it subscribed; when the desktop hadn't joined the rendezvous
  // yet, the signaling server dropped the offer into an empty room and the
  // whole cold-start stalled until the 8 s negotiation timer fired.
  describe("cold-start peer wait (F1)", () => {
    it("holds in 'awaiting-peer' — no offer — when the room is empty on subscribe", async () => {
      const { rtc, sig, pcs } = makeRtc()
      sig.peersOnSubscribe = [] // desktop not in the rendezvous yet
      void rtc.connect().catch(() => {})
      await new Promise((r) => setTimeout(r, 5))

      expect(rtc.getState()).toBe("awaiting-peer")
      // Critically: NO offer was fired into the empty room, and no peer
      // connection was even constructed.
      expect(sig.sent.some((m) => m.kind === "rtc:offer")).toBe(false)
      expect(pcs.length).toBe(0)
      rtc.close()
    })

    it("starts negotiating the moment the desktop peer joins", async () => {
      const { rtc, sig, pcs } = makeRtc()
      sig.peersOnSubscribe = []
      const connect = rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("awaiting-peer")

      // Desktop's signaling client subscribes → server relays peerJoined.
      sig.emitPeerJoined("desktop")
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("negotiating")
      expect(pcs.length).toBe(1)
      expect(sig.sent.some((m) => m.kind === "rtc:offer")).toBe(true)

      // Handshake completes normally.
      sig.emitEnvelope(envelope("rtc:answer", { sdp: "v=0\r\nmock-answer" } as RtcAnswerBody))
      pcs[0].channels[0].open()
      await connect
      expect(rtc.getState()).toBe("open")
    })

    it("negotiates immediately when the desktop is already in the room on subscribe", async () => {
      const { rtc, sig } = makeRtc()
      // Default peersOnSubscribe already lists the desktop.
      void rtc.connect().catch(() => {})
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("negotiating")
      expect(sig.sent.some((m) => m.kind === "rtc:offer")).toBe(true)
      rtc.close()
    })

    it("does NOT arm the negotiation timeout while awaiting a peer; fails only after the peer-wait window", async () => {
      // Real timers with short windows: the negotiation timeout (30ms) is
      // SHORTER than the peer-wait window (150ms). If the negotiation timer
      // were (wrongly) armed at subscribe time, we'd fail at ~30ms; instead we
      // must stay in `awaiting-peer` until the peer-wait window elapses.
      const { rtc, sig } = makeRtc({ negotiationTimeoutMs: 30, peerWaitTimeoutMs: 150 })
      sig.peersOnSubscribe = []
      const connect = rtc.connect()
      connect.catch(() => undefined)
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("awaiting-peer")

      // Past the negotiation timeout, well before the peer-wait window.
      await new Promise((r) => setTimeout(r, 60))
      expect(rtc.getState()).toBe("awaiting-peer")

      // Past the peer-wait window → fails over so the caller can drop to WS.
      await new Promise((r) => setTimeout(r, 120))
      expect(rtc.getState()).toBe("failed")
    })

    it("peerLeft before the channel opens fails fast (F7)", async () => {
      const { rtc, sig } = makeRtc()
      const connect = rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("negotiating")
      // Desktop drops mid-handshake — don't wait out the negotiation timer.
      sig.emitPeerLeft("desktop")
      await expect(connect).rejects.toThrow(/peer left the rendezvous/i)
      expect(rtc.getState()).toBe("failed")
    })
  })

  it("forwards local ICE candidates through signaling", async () => {
    const { rtc, sig, pcs } = makeRtc({ disconnectedGraceMs: 0 })
    void rtc.connect().catch(() => {})
    await new Promise((r) => setTimeout(r, 5))
    pcs[0].fireIceCandidate({ candidate: "candidate:1 1 udp" } as RTCIceCandidateInit)
    expect(sig.sent.some((m) => m.kind === "rtc:ice")).toBe(true)
  })

  it("call() round-trips an RPC over the DataChannel", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((r) => setTimeout(r, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect

    const pending = rtc.call<{ count: number }>("ping", { n: 1 })
    const dc = pcs[0].channels[0]
    // Inspect the sent envelope.
    const sent = dc.sent
      .map((raw) => JSON.parse(raw) as RtcMessage)
      .find((frame) => typeof frame.id === "string")!
    expect(sent.method).toBe("ping")
    // Server replies.
    dc.push({ id: sent.id, ok: true, result: { count: 42 } } satisfies RtcResponse)
    const result = await pending
    expect(result).toEqual({ count: 42 })
  })

  it.each([
    ["datachannel", "codeserver_ensure", 300_000],
    ["relay", "codeserver_ensure", 300_000],
    ["datachannel", "plugin_api_invoke", 690_000],
    ["relay", "plugin_api_invoke", 690_000],
    ["datachannel", "codeserver_status", 30_000],
    ["relay", "codeserver_status", 30_000],
  ])("uses the command deadline over %s for %s", async (carrier, command, timeoutMs) => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 5))
    if (carrier === "relay") {
      sig.emitEnvelope(envelope("hello", { deviceId: "host", relay: true }, 1))
    } else {
      sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
      pcs[0].channels[0].open()
    }
    await connect
    jest.useFakeTimers()
    let settled = false
    const params =
      command === "plugin_api_invoke"
        ? { request: { api: "shell:read" } }
        : { root: "/host/workspaces/app" }
    const pending = rtc.call(command, params).catch((error) => {
      settled = true
      return error
    })
    try {
      await jest.advanceTimersByTimeAsync(timeoutMs - 1)
      expect(settled).toBe(false)
      await jest.advanceTimersByTimeAsync(1)
      await expect(pending).resolves.toThrow(`RPC '${command}' timed out`)
    } finally {
      rtc.close()
      jest.useRealTimers()
    }
  })

  describe("catalog()", () => {
    async function openRtc() {
      const made = makeRtc()
      const connect = made.rtc.connect()
      await new Promise((resolve) => setTimeout(resolve, 5))
      made.sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
      made.pcs[0].channels[0].open()
      await connect
      return { ...made, dc: made.pcs[0].channels[0] }
    }

    /** Answer each catalog-get frame in turn, as the Host would. */
    function host(
      dc: { sent: string[]; push: (frame: unknown) => void },
      answer: (cursor: number, request: RtcMessage) => RtcResponse | null
    ) {
      const seen = new Set<string>()
      const requests: RtcMessage[] = []
      const timer = setInterval(() => {
        for (const raw of dc.sent) {
          const frame = JSON.parse(raw) as RtcMessage
          if (frame.kind !== "catalog-get" || seen.has(frame.id)) continue
          seen.add(frame.id)
          requests.push(frame)
          const response = answer(Number(frame.params?.cursor), frame)
          if (response) dc.push({ ...response, id: frame.id })
        }
      }, 1)
      return { requests, stop: () => clearInterval(timer) }
    }

    const page = (cursor: number, names: string[], next?: number, etag = '"h.a"') => ({
      id: "",
      ok: true as const,
      result: {
        contractVersion: 4,
        catalogHash: "h",
        plane: "device",
        etag,
        commands: names.map((name) => ({ name })),
        schemas: Object.fromEntries(names.map((name) => [name, { input: { cursor } }])),
        ...(next === undefined ? {} : { nextCursor: next }),
      },
    })

    it("joins the Host's pages into the catalog document", async () => {
      const { rtc, dc } = await openRtc()
      const fake = host(dc, (cursor) => (cursor === 0 ? page(0, ["a", "b"], 2) : page(2, ["c"])))
      try {
        await expect(rtc.catalog()).resolves.toEqual({
          contractVersion: 4,
          catalogHash: "h",
          plane: "device",
          commands: [{ name: "a" }, { name: "b" }, { name: "c" }],
          schemas: {
            a: { input: { cursor: 0 } },
            b: { input: { cursor: 0 } },
            c: { input: { cursor: 2 } },
          },
        })
        expect(fake.requests.map((r) => [r.method, r.params?.cursor])).toEqual([
          [RTC_CATALOG_METHOD, 0],
          [RTC_CATALOG_METHOD, 2],
        ])
      } finally {
        fake.stop()
      }
    })

    it("reads the list again once when it changed between pages", async () => {
      const { rtc, dc } = await openRtc()
      let round = 0
      const fake = host(dc, (cursor) => {
        if (cursor === 0) round++
        if (round === 1)
          return cursor === 0 ? page(0, ["a"], 1) : page(1, ["b"], undefined, '"h.b"')
        return cursor === 0 ? page(0, ["a"], 1, '"h.b"') : page(1, ["b"], undefined, '"h.b"')
      })
      try {
        const catalog = await rtc.catalog()
        expect(catalog.commands).toEqual([{ name: "a" }, { name: "b" }])
        expect(fake.requests).toHaveLength(4)
      } finally {
        fake.stop()
      }
    })

    it("names an older Host that dispatches the control method as a command", async () => {
      const { rtc, dc } = await openRtc()
      const fake = host(dc, () => ({
        id: "",
        ok: false,
        error: { code: "unknown_command", message: "unknown command host.catalog.get" },
      }))
      try {
        await expect(rtc.catalog()).rejects.toBeInstanceOf(RtcCatalogUnsupportedError)
      } finally {
        fake.stop()
      }
    })

    it("refuses a page that does not advance", async () => {
      const { rtc, dc } = await openRtc()
      const fake = host(dc, () => page(0, ["a"], 0))
      try {
        await expect(rtc.catalog()).rejects.toThrow("malformed catalog page")
      } finally {
        fake.stop()
      }
    })
  })

  it("keeps Host refusals typed and preserves the legacy rate limit wait", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect
    const dc = pcs[0].channels[0]
    const result = rtc.call("ping").catch((error: unknown) => error)
    const request = dc.sent
      .map((raw) => JSON.parse(raw) as RtcMessage)
      .find((frame) => frame.method === "ping")!
    dc.push({
      id: request.id,
      ok: false,
      error: { code: "rate_limited", message: "retry_after_seconds=2", retryable: true },
    })
    await expect(result).resolves.toMatchObject({
      code: "rate_limited",
      retryAfterMs: 2_000,
      retryable: true,
    })
    expect(await result).not.toBeInstanceOf(RtcCarrierError)
    rtc.close()
  })

  it("preserves local signaling overload without marking the carrier broken", async () => {
    const { rtc, sig } = makeRtc()
    const connect = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 5))
    sig.emitEnvelope(envelope("hello", { deviceId: "host", relay: true }, 1))
    await connect
    const overload = Object.assign(new Error("signaling: outbound signaling queue is full"), {
      code: "signaling_queue_full",
    })
    sig.sendError = overload
    await expect(rtc.call("ping")).rejects.toBe(overload)
    expect(rtc.getState()).toBe("open")
    rtc.close()
  })

  it("honors an existing logical deadline and removes the pending RPC", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect
    jest.useFakeTimers()
    try {
      const result = rtc
        .call("codeserver_ensure", {}, { deadlineAt: Date.now() + 5_000 })
        .catch((error: unknown) => error)
      await jest.advanceTimersByTimeAsync(5_000)
      await expect(result).resolves.toThrow("timed out")
      expect((rtc as unknown as { pending: Map<string, unknown> }).pending.size).toBe(0)
    } finally {
      rtc.close()
      jest.useRealTimers()
    }
  })

  it("keeps paced binary progress alive beyond 30s but expires a stalled stream", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect
    jest.useFakeTimers()
    try {
      const dc = pcs[0].channels[0]
      let settled = false
      const result = rtc
        .readBinary({
          kind: "session-media",
          sessionId: "s1",
          hash: "a".repeat(64),
          variant: "canonical",
        })
        .catch((error: unknown) => {
          settled = true
          return error
        })
      const request = dc.sent
        .map((raw) => JSON.parse(raw) as { kind?: string; id?: string })
        .find((frame) => frame.kind === "binary-resource")!
      await jest.advanceTimersByTimeAsync(25_000)
      dc.push({
        kind: "binary-resource-start",
        id: request.id,
        mediaType: "image/png",
        totalBytes: 4,
        totalChunks: 2,
      })
      await jest.advanceTimersByTimeAsync(20_000)
      expect(settled).toBe(false)
      const frame = new ArrayBuffer(50)
      const bytes = new Uint8Array(frame)
      bytes.set([0x43, 0x47, 0x4d, 0x31])
      bytes.set(new TextEncoder().encode(request.id!), 4)
      new DataView(frame).setUint32(40, 0)
      new DataView(frame).setUint32(44, 2)
      bytes.set([1, 2], 48)
      dc.pushBinary(frame)
      await jest.advanceTimersByTimeAsync(29_000)
      expect(settled).toBe(false)
      // Duplicate frames and start metadata do not buy another idle period.
      dc.pushBinary(frame)
      dc.push({
        kind: "binary-resource-start",
        id: request.id,
        mediaType: "image/png",
        totalBytes: 4,
        totalChunks: 2,
      })
      await jest.advanceTimersByTimeAsync(1_000)
      await expect(result).resolves.toThrow("binary resource timed out")
    } finally {
      rtc.close()
      jest.useRealTimers()
    }
  })

  describe("an answer larger than one message (P01)", () => {
    async function open() {
      const made = makeRtc()
      const connect = made.rtc.connect()
      await new Promise((resolve) => setTimeout(resolve, 5))
      made.sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
      const dc = made.pcs[0].channels[0]
      dc.open()
      await connect
      const request = async (options = {}) => {
        const pending = made.rtc.call("sync_pull", { table: "messages" }, options)
        pending.catch(() => {})
        await new Promise((resolve) => setTimeout(resolve, 0))
        const frame = JSON.parse(dc.sent.at(-1)!) as { id: string; largeResultId: string }
        return { pending, frame }
      }
      const answer = (id: string, body: unknown, chunkBytes = 30_000) => {
        const bytes = new TextEncoder().encode(JSON.stringify(body))
        const totalChunks = Math.ceil(bytes.byteLength / chunkBytes)
        dc.push({
          kind: "binary-resource-start",
          id,
          mediaType: "application/json",
          totalBytes: bytes.byteLength,
          totalChunks,
        })
        const chunk = (index: number) =>
          dc.pushBinary(
            binaryFrame(id, index, totalChunks, [
              ...bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes),
            ])
          )
        return { totalChunks, chunk }
      }
      return { ...made, dc, request, answer }
    }

    it("arrives as the resource it offered to take", async () => {
      const { rtc, request, answer } = await open()
      const { pending, frame } = await request()
      const result = { rows: ["\u4e2d".repeat(400_000)] }
      const { totalChunks, chunk } = answer(frame.largeResultId, { id: frame.id, ok: true, result })
      for (let index = 0; index < totalChunks; index++) chunk(index)
      await expect(pending).resolves.toEqual(result)
      rtc.close()
    })

    it("carries a refusal, and refuses an answer to something else", async () => {
      const { rtc, request, answer } = await open()
      const refused = await request()
      answer(refused.frame.largeResultId, {
        id: refused.frame.id,
        ok: false,
        error: { code: "forbidden", message: "no" },
      }).chunk(0)
      await expect(refused.pending).rejects.toMatchObject({ code: "forbidden" })
      const mixed = await request()
      answer(mixed.frame.largeResultId, { id: "rpc-other", ok: true, result: 1 }).chunk(0)
      await expect(mixed.pending).rejects.toThrow("answers another request")
      rtc.close()
    })

    it("fails with its carrier, and drops what arrives after the caller left", async () => {
      const { rtc, request, answer } = await open()
      const abort = new AbortController()
      const left = await request({ signal: abort.signal })
      const late = answer(left.frame.largeResultId, { id: left.frame.id, ok: true, result: 1 })
      abort.abort(new Error("gone"))
      await expect(left.pending).rejects.toThrow("gone")
      expect(() => late.chunk(0)).not.toThrow()

      const cut = await request()
      answer(cut.frame.largeResultId, { id: cut.frame.id, ok: true, result: 1 })
      rtc.close()
      await expect(cut.pending).rejects.toThrow()
    })
  })

  it("readBinary() reassembles raw resource chunks without JSON/base64", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect

    const dc = pcs[0].channels[0]
    const pending = rtc.readBinary({
      kind: "session-media",
      sessionId: "s1",
      hash: "a".repeat(64),
      variant: "canonical",
    })
    const request = dc.sent
      .map((raw) => JSON.parse(raw) as { kind?: string; id?: string })
      .find((frame) => frame.kind === "binary-resource")!
    expect(dc.binaryType).toBe("arraybuffer")
    dc.push({
      kind: "binary-resource-start",
      id: request.id,
      mediaType: "image/png",
      totalBytes: 4,
      totalChunks: 1,
    })
    const frame = new ArrayBuffer(48 + 4)
    const frameBytes = new Uint8Array(frame)
    frameBytes.set([0x43, 0x47, 0x4d, 0x31], 0)
    frameBytes.set(new TextEncoder().encode(request.id!), 4)
    const view = new DataView(frame)
    view.setUint32(40, 0)
    view.setUint32(44, 1)
    frameBytes.set([0, 255, 17, 99], 48)
    dc.pushBinary(frame)

    await expect(pending).resolves.toEqual({
      bytes: Uint8Array.from([0, 255, 17, 99]),
      mediaType: "image/png",
    })
  })

  it("dispatches inbound events to subscribers", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((r) => setTimeout(r, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect

    const received: unknown[] = []
    rtc.subscribe("topic", (p) => received.push(p))
    pcs[0].channels[0].push({
      kind: "event",
      event: "topic",
      seq: 5,
      payload: { hello: "world" },
    })
    expect(received).toEqual([{ hello: "world" }])
    expect(rtc.getSeqCursor()).toEqual({ topic: 5 })
    expect(pcs[0].channels[0].sent.map((raw) => JSON.parse(raw))).toContainEqual({
      kind: "event-ack",
      seq: 5,
    })
  })

  describe("event subscriptions", () => {
    async function openDc() {
      const made = makeRtc()
      const connect = made.rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      made.sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
      return { ...made, connect, dc: made.pcs[0].channels[0] }
    }
    const frames = (dc: FakeDataChannel) => dc.sent.map((raw) => JSON.parse(raw))

    it("asks the Host for a non-default channel, before the resume, when the lane opens", async () => {
      const { rtc, connect, dc } = await openDc()
      // Subscribed while negotiating: nothing can be sent yet.
      rtc.subscribe("external-agent://stdout", () => {})
      expect(dc.sent).toHaveLength(0)
      dc.open()
      await connect

      const sent = frames(dc)
      const subscribe = sent.findIndex((f) => f.kind === "event-subscribe")
      const resume = sent.findIndex((f) => f.kind === "event-resume")
      expect(sent[subscribe]).toEqual({
        kind: "event-subscribe",
        mode: "add",
        channels: ["external-agent://stdout"],
      })
      // The replay the resume asks for is filtered by the subscription.
      expect(subscribe).toBeLessThan(resume)
      rtc.close()
    })

    it("adds a channel once, and removes it when its last handler leaves", async () => {
      const { rtc, connect, dc } = await openDc()
      dc.open()
      await connect
      const before = dc.sent.length

      const first = rtc.subscribe("external-agent://stderr", () => {})
      const second = rtc.subscribe("external-agent://stderr", () => {})
      first()
      first()
      expect(frames(dc).slice(before)).toEqual([
        { kind: "event-subscribe", mode: "add", channels: ["external-agent://stderr"] },
      ])
      second()
      expect(frames(dc).slice(before)).toEqual([
        { kind: "event-subscribe", mode: "add", channels: ["external-agent://stderr"] },
        { kind: "event-subscribe", mode: "remove", channels: ["external-agent://stderr"] },
      ])
      rtc.close()
    })

    it("resolves whenSubscribed on the Host's answer for exactly the named channels", async () => {
      const { rtc, connect, dc } = await openDc()
      dc.open()
      await connect
      rtc.subscribe("external-agent://stdout", () => {})
      rtc.subscribe("external-agent://exit", () => {})

      let resolved = false
      const waiting = rtc
        .whenSubscribed(["external-agent://stdout", "external-agent://exit"], 60_000)
        .then(() => {
          resolved = true
        })
      // An answer naming only one channel does not release a two-channel wait.
      dc.push({ kind: "event-subscribed", channels: ["external-agent://stdout"], rejected: [] })
      await new Promise((r) => setTimeout(r, 0))
      expect(resolved).toBe(false)
      // A refusal is an answer too: nothing will arrive, and waiting won't help.
      dc.push({
        kind: "event-subscribed",
        channels: ["external-agent://stdout"],
        rejected: [{ channel: "external-agent://exit", reason: "scope" }],
      })
      await waiting
      expect(resolved).toBe(true)
      expect(rtc.hasSubscribedChannels(["external-agent://stdout"])).toBe(true)
      expect(rtc.hasSubscribedChannels(["external-agent://exit"])).toBe(false)
      // Already answered: no wait at all.
      await expect(rtc.whenSubscribed(["external-agent://stdout"])).resolves.toBeUndefined()
      rtc.close()
      expect(rtc.hasSubscribedChannels(["external-agent://stdout"])).toBe(false)
    })

    it("gives up waiting after the timeout instead of hanging on a silent Host", async () => {
      jest.useFakeTimers({ doNotFake: ["queueMicrotask"] })
      try {
        const { rtc, connect, dc } = await openDcWithFakeTimers()
        dc.open()
        await connect
        rtc.subscribe("external-agent://stdout", () => {})
        const waiting = rtc.whenSubscribed(["external-agent://stdout"], 1_000)
        await jest.advanceTimersByTimeAsync(1_000)
        await expect(waiting).resolves.toBeUndefined()
        rtc.close()
      } finally {
        jest.useRealTimers()
      }

      async function openDcWithFakeTimers() {
        const made = makeRtc()
        const connect = made.rtc.connect()
        await jest.advanceTimersByTimeAsync(5)
        made.sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
        return { ...made, connect, dc: made.pcs[0].channels[0] }
      }
    })
  })

  it("never touches localStorage when the event cursor is not persisted", async () => {
    const getItem = jest.fn(() => "3850")
    const setItem = jest.fn()
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem, setItem },
    })
    try {
      const { rtc, sig, pcs } = makeRtc({ persistEventCursor: false })
      const connect = rtc.connect()
      await new Promise((resolve) => setTimeout(resolve, 5))
      sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
      const dc = pcs[0].channels[0]
      dc.open()
      await connect
      // A fresh room resumes from zero, not from a stored cursor.
      expect(dc.sent.map((raw) => JSON.parse(raw))).toContainEqual({
        kind: "event-resume",
        since: 0,
      })
      dc.push({ kind: "event", event: "x", seq: 1, payload: {} })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(getItem).not.toHaveBeenCalled()
      expect(setItem).not.toHaveBeenCalled()
    } finally {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous)
      else Reflect.deleteProperty(globalThis, "localStorage")
    }
  })

  it("takes a restarted Host's lower cursor from its resync instead of dropping its events", async () => {
    // The phone saved cursor 3850 under the Host's previous process. The
    // restarted Host's bus is at 238, so it answers the resume with a resync;
    // keeping 3850 dropped event 239 and everything after it as already seen.
    const stored = new Map([["cognia:rtc-event-cursor:room-1", "3850"]])
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, value),
      },
    })
    // No resolver yet, as on the device: the boot that installs them waits on
    // the manifest read this very transport has to carry.
    try {
      const { rtc, sig, pcs } = makeRtc()
      const connect = rtc.connect()
      await new Promise((resolve) => setTimeout(resolve, 5))
      sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
      const dc = pcs[0].channels[0]
      dc.open()
      await connect
      expect(dc.sent.map((raw) => JSON.parse(raw))).toContainEqual({
        kind: "event-resume",
        since: 3850,
      })

      const received: unknown[] = []
      rtc.subscribe("external-agent://session-event", (payload) => received.push(payload))
      dc.push({ kind: "resync_required", domains: ["*"], cursor: 238 })
      await new Promise((resolve) => setTimeout(resolve, 0))
      dc.push({
        kind: "event",
        event: "external-agent://session-event",
        seq: 239,
        payload: { runId: "rer_1", seq: 1 },
      })
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(received).toContainEqual({ runId: "rer_1", seq: 1 })
      expect(stored.get("cognia:rtc-event-cursor:room-1")).toBe("239")
      expect(rtc.getState()).toBe("open")
    } finally {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous)
      else Reflect.deleteProperty(globalThis, "localStorage")
    }
  })

  it("surfaces an explicit resync requirement to every registered event domain", async () => {
    const resolveSnapshot = jest.fn(async () => {})
    const removeResolver = remoteEventResyncCoordinator.register("topic", resolveSnapshot)
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect

    const received: unknown[] = []
    rtc.subscribe("topic", (payload) => received.push(payload))
    pcs[0].channels[0].push({
      kind: "resync_required",
      domains: ["topic"],
      cursor: 7,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(resolveSnapshot).toHaveBeenCalledTimes(1)
    expect(received).toEqual([{ type: "resync_required", domains: ["topic"] }])
    expect(pcs[0].channels[0].sent.map((raw) => JSON.parse(raw))).toContainEqual({
      kind: "event-resume",
      since: 0,
    })
    expect(pcs[0].channels[0].sent.map((raw) => JSON.parse(raw))).toContainEqual({
      kind: "event-ack",
      seq: 7,
    })
    removeResolver()
  })

  it("does not dispatch duplicate or out-of-order events", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((r) => setTimeout(r, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect

    const received: unknown[] = []
    rtc.subscribe("topic", (payload) => received.push(payload))
    const dc = pcs[0].channels[0]
    dc.push({ kind: "event", event: "topic", seq: 5, payload: "fresh" })
    dc.push({ kind: "event", event: "topic", seq: 5, payload: "duplicate" })
    dc.push({ kind: "event", event: "topic", seq: 4, payload: "stale" })

    expect(received).toEqual(["fresh"])
    expect(rtc.getSeqCursor()).toEqual({ topic: 5 })
  })

  // ADR-0127 §2: `event-batch` frames expand into the single-event path
  // (seq cursor, dedupe) exactly like lone `event` frames.
  it("expands an event-batch envelope through the same cursor and dedupe path", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((r) => setTimeout(r, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect

    const received: unknown[] = []
    rtc.subscribe("topic", (payload) => received.push(payload))
    const dc = pcs[0].channels[0]
    dc.push({ kind: "event", event: "topic", seq: 2, payload: "lone" })
    dc.push({
      kind: "event-batch",
      event: "topic",
      seq_from: 2,
      seq_to: 5,
      frames: [
        { kind: "event", event: "topic", seq: 2, payload: "dup" },
        { kind: "event", event: "topic", seq: 3, payload: "b3" },
        { kind: "event", event: "topic", seq: 4, payload: "b4" },
        { kind: "event", event: "topic", seq: 5, payload: "b5" },
      ],
    })
    dc.push({ kind: "event", event: "topic", seq: 4, payload: "stale" })

    expect(received).toEqual(["lone", "b3", "b4", "b5"])
    expect(rtc.getSeqCursor()).toEqual({ topic: 5 })
    rtc.close()
  })

  describe("confirming a batch (P05)", () => {
    const batchOf = (from: number, count: number) => ({
      kind: "event-batch",
      event: "topic",
      seq_from: from,
      seq_to: from + count - 1,
      frames: Array.from({ length: count }, (_, i) => ({
        kind: "event",
        event: "topic",
        seq: from + i,
        payload: from + i,
      })),
    })

    async function openWithStorage() {
      const saved: string[] = []
      const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: { getItem: () => null, setItem: (_key: string, value: string) => saved.push(value) },
      })
      const { rtc, sig, pcs } = makeRtc()
      const connect = rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
      const dc = pcs[0].channels[0]
      dc.open()
      await connect
      const acks = () =>
        dc.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.kind === "event-ack")
      const restore = () => {
        rtc.close()
        if (previous) Object.defineProperty(globalThis, "localStorage", previous)
        else Reflect.deleteProperty(globalThis, "localStorage")
      }
      return { rtc, dc, saved, acks, restore }
    }

    it("saves and acknowledges once, at the last event delivered", async () => {
      const { rtc, dc, saved, acks, restore } = await openWithStorage()
      try {
        const received: unknown[] = []
        const savedDuringDelivery: number[] = []
        rtc.subscribe("topic", (payload) => {
          received.push(payload)
          savedDuringDelivery.push(saved.length)
        })
        dc.push(batchOf(1, 256))
        expect(received).toHaveLength(256)
        expect(saved).toEqual(["256"])
        expect(acks()).toEqual([{ kind: "event-ack", seq: 256 }])
        // Only what was handled is recorded, so nothing is before the end.
        expect(new Set(savedDuringDelivery)).toEqual(new Set([0]))

        // Nothing new, nothing to confirm; a part that is new is confirmed.
        dc.push(batchOf(1, 256))
        expect(saved).toHaveLength(1)
        dc.push(batchOf(250, 10))
        expect(received).toHaveLength(259)
        expect(saved).toEqual(["256", "259"])
        expect(acks().at(-1)).toEqual({ kind: "event-ack", seq: 259 })
      } finally {
        restore()
      }
    })

    it("confirms a batch whose handler throws, as it does a lone event", async () => {
      const { rtc, dc, saved, restore } = await openWithStorage()
      try {
        rtc.subscribe("topic", (payload) => {
          if (payload === 2) throw new Error("handler")
        })
        dc.push(batchOf(1, 3))
        expect(saved).toEqual(["3"])
      } finally {
        restore()
      }
    })
  })

  // A batch may interleave channels (raw + canonical per token); each frame
  // goes to its own channel and cursor, whatever the envelope's `event`.
  it("routes each frame of a mixed-channel event-batch by its own channel", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((r) => setTimeout(r, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect

    const raw: unknown[] = []
    const canonical: unknown[] = []
    rtc.subscribe("claude://message", (payload) => raw.push(payload))
    rtc.subscribe("agent://message", (payload) => canonical.push(payload))
    pcs[0].channels[0].push({
      kind: "event-batch",
      event: "claude://message",
      seq_from: 1,
      seq_to: 4,
      frames: [
        { kind: "event", event: "claude://message", seq: 1, payload: "r1" },
        { kind: "event", event: "agent://message", seq: 2, payload: "e1" },
        { kind: "event", event: "claude://message", seq: 3, payload: "r2" },
        { kind: "event", event: "agent://message", seq: 4, payload: "e2" },
      ],
    })

    expect(raw).toEqual(["r1", "r2"])
    expect(canonical).toEqual(["e1", "e2"])
    expect(rtc.getSeqCursor()).toEqual({ "claude://message": 3, "agent://message": 4 })
    rtc.close()
  })

  it("queues remote ICE until the answer has been applied", async () => {
    const { rtc, sig, pcs } = makeRtc()
    void rtc.connect().catch(() => {})
    await new Promise((r) => setTimeout(r, 5))
    const candidate = { candidate: "candidate:remote 1 udp" } as RTCIceCandidateInit

    sig.emitEnvelope(envelope("rtc:ice", { candidate } as RtcIceBody))
    await new Promise((r) => setTimeout(r, 0))
    expect(pcs[0].iceCandidates).toEqual([])

    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    await new Promise((r) => setTimeout(r, 0))
    expect(pcs[0].iceCandidates).toEqual([candidate])
    rtc.close()
  })

  it("serializes the idempotency key at the RPC top level", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((r) => setTimeout(r, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect

    const pending = rtc.call("mutate", { value: 1 }, { idempotencyKey: "idem-1" })
    const sent = pcs[0].channels[0].sent
      .map((raw) => JSON.parse(raw) as RtcMessage)
      .find((frame) => typeof frame.id === "string")!
    expect(sent).toMatchObject({
      method: "mutate",
      params: { value: 1 },
      idempotencyKey: "idem-1",
      protocolVersion: 2,
    })
    expect(sent.params).not.toHaveProperty("idempotencyKey")
    pcs[0].channels[0].push({ id: sent.id, ok: true, result: null } satisfies RtcResponse)
    await pending
  })

  it("carries the caller's traceparent as a top-level frame field, and omits it when absent", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((r) => setTimeout(r, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect

    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    const traced = rtc.call("agent_send", { sessionId: "s" }, { traceparent })
    const untraced = rtc.call("agent_send", { sessionId: "t" })
    const frames = pcs[0].channels[0].sent
      .map((raw) => JSON.parse(raw) as RtcMessage)
      .filter((frame) => typeof frame.id === "string")
    expect(frames[0]).toMatchObject({ method: "agent_send", traceparent, protocolVersion: 2 })
    expect(frames[0].params).not.toHaveProperty("traceparent")
    expect(frames[1]).not.toHaveProperty("traceparent")
    for (const frame of frames) {
      pcs[0].channels[0].push({ id: frame.id, ok: true, result: null } satisfies RtcResponse)
    }
    await Promise.all([traced, untraced])
  })

  it("negotiation timeout transitions to failed and rejects connect", async () => {
    jest.useFakeTimers()
    const { rtc } = makeRtc()
    const connect = rtc.connect()
    // Drive past the negotiation timeout (default 20s).
    await Promise.resolve()
    jest.advanceTimersByTime(20_500)
    await expect(connect).rejects.toThrow(/timed out/i)
    expect(rtc.getState()).toBe("failed")
    jest.useRealTimers()
  })

  it("applies refreshed TURN configuration to the live peer and future rebuilds", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((r) => setTimeout(r, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect

    const refreshed: RTCConfiguration = {
      iceServers: [
        {
          urls: "turns:turn.example.com:5349?transport=tcp",
          username: "ephemeral",
          credential: "rotated",
        },
      ],
    }
    rtc.updateRtcConfiguration(refreshed)

    expect(pcs[0].configuration).toEqual(refreshed)
  })

  it("ICE failure mid-session attempts an ICE restart before tearing down", async () => {
    // ICE restart (ADR-0021): a mid-session ICE failure first re-offers with
    // `iceRestart: true` on the SAME peer connection (preserving DTLS + the
    // data channel) rather than tearing everything down. The dedicated
    // "ICE restart" block below covers recovery / escalation. `makeRtc`
    // leaves iceRestartMaxAttempts at its default (2).
    const { rtc, sig, pcs } = makeRtc({ disconnectedGraceMs: 0 })
    const connect = rtc.connect()
    await new Promise((r) => setTimeout(r, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect

    pcs[0].setIceState("failed")
    await new Promise((r) => setTimeout(r, 5))
    // Stays open, re-offers with iceRestart on the SAME pc — no new peer.
    expect(rtc.getState()).toBe("open")
    expect(pcs.length).toBe(1)
    expect(pcs[0].offerOptions.some((o) => o?.iceRestart === true)).toBe(true)
    expect(sig.sent.filter((m) => m.kind === "rtc:offer")).toHaveLength(2)
    rtc.close()
  })

  it("close() shuts down signaling and pending RPCs", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connect = rtc.connect()
    await new Promise((r) => setTimeout(r, 5))
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    pcs[0].channels[0].open()
    await connect

    const pending = rtc.call("never-replies")
    rtc.close()
    await expect(pending).rejects.toThrow(/closing/i)
    expect(rtc.getState()).toBe("closed")
    // Graceful shutdown: rtc:close is relayed best-effort, then the WS is
    // torn down once the signed frame settles.
    await new Promise((r) => setTimeout(r, 0))
    expect(sig.sent.some((m) => m.kind === "rtc:close")).toBe(true)
    expect(sig.closed).toBe(true)
  })

  it("announces identity with a hello envelope before the offer", async () => {
    const { rtc, sig } = makeRtc()
    void rtc.connect().catch(() => {})
    await new Promise((r) => setTimeout(r, 5))
    const helloIdx = sig.sent.findIndex((m) => m.kind === "hello")
    const offerIdx = sig.sent.findIndex((m) => m.kind === "rtc:offer")
    expect(helloIdx).toBeGreaterThanOrEqual(0)
    expect(offerIdx).toBeGreaterThan(helloIdx)
    expect(sig.sent[helloIdx].body).toEqual({ deviceId: "dev-1", relay: true, relayMux: true })
    rtc.close()
  })

  it.each(["connect_timeout", "challenge_timeout", "subscribe_timeout", "pong_timeout"])(
    "allows the signaling client to recover from %s during initial connection",
    async (code) => {
      const { rtc, sig } = makeRtc({ p2p: false })
      const connecting = rtc.connect()
      await new Promise((resolve) => setTimeout(resolve, 5))
      sig.emitError(code)
      for (const listener of sig.listeners.state) listener("reconnecting")
      expect(sig.closed).toBe(false)
      expect(rtc.getState()).not.toBe("failed")
      for (const listener of sig.listeners.subscribed) listener({ peers: DESKTOP_PRESENT })
      await new Promise((resolve) => setTimeout(resolve, 0))
      sig.emitEnvelope(envelope("hello", { deviceId: "host", relay: true }))
      await connecting
      expect(rtc.getState()).toBe("open")
      rtc.close()
    }
  )

  it("rebuilds an interrupted initial P2P negotiation when signaling recovers", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connecting = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 5))
    sig.emitError("subscribe_timeout")
    for (const listener of sig.listeners.state) listener("reconnecting")
    expect(sig.closed).toBe(false)
    for (const listener of sig.listeners.subscribed) listener({ peers: DESKTOP_PRESENT })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(pcs).toHaveLength(2)
    pcs[1].channels[0].open()
    await connecting
    expect(rtc.getState()).toBe("open")
    rtc.close()
  })

  it.each(["auth_failed", "session_replaced"])(
    "rejects permanent %s without retry",
    async (code) => {
      const { rtc, sig } = makeRtc()
      const connecting = rtc.connect()
      await new Promise((resolve) => setTimeout(resolve, 5))
      sig.emitError(code)
      await expect(connecting).rejects.toThrow("signaling rejected")
      expect(sig.closed).toBe(true)
      expect(rtc.getState()).toBe("failed")
    }
  )

  it("fails fast on a signaling error during negotiation (no 8s wait)", async () => {
    const { rtc, sig } = makeRtc()
    const connect = rtc.connect()
    await new Promise((r) => setTimeout(r, 5)) // reach 'negotiating'
    // A server error means a handshake frame was dropped — abort immediately
    // rather than stalling until the negotiation timeout.
    sig.emitError("rate_limited", "too many frames")
    await expect(connect).rejects.toThrow(/signaling error during negotiation/i)
    expect(rtc.getState()).toBe("failed")
  })

  it("call() rejects when DataChannel isn't open yet", async () => {
    const { rtc } = makeRtc()
    await expect(rtc.call("anything")).rejects.toThrow(/not open/i)
  })

  describe("getSelectedCandidateKind", () => {
    async function openRtc(): Promise<{ rtc: TransportRtc; pc: FakePeerConnection }> {
      const { rtc, sig, pcs } = makeRtc()
      const connect = rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
      pcs[0].channels[0].open()
      await connect
      return { rtc, pc: pcs[0] }
    }

    it("returns 'unknown' when the data channel is not open", async () => {
      const { rtc } = makeRtc()
      expect(await rtc.getSelectedCandidateKind()).toBe("unknown")
    })

    it("returns 'host' when the selected pair is a host candidate", async () => {
      const { rtc, pc } = await openRtc()
      pc.statsEntries = [
        {
          type: "candidate-pair",
          id: "pair-1",
          selected: true,
          nominated: true,
          state: "succeeded",
          localCandidateId: "local-1",
        },
        { type: "local-candidate", id: "local-1", candidateType: "host" },
      ]
      expect(await rtc.getSelectedCandidateKind()).toBe("host")
    })

    it("returns 'relay' for a TURN-routed pair", async () => {
      const { rtc, pc } = await openRtc()
      pc.statsEntries = [
        {
          type: "candidate-pair",
          id: "pair-1",
          nominated: true,
          state: "succeeded",
          localCandidateId: "local-1",
        },
        { type: "local-candidate", id: "local-1", candidateType: "relay" },
      ]
      expect(await rtc.getSelectedCandidateKind()).toBe("relay")
    })

    it("returns 'srflx' for a server-reflexive selection", async () => {
      const { rtc, pc } = await openRtc()
      pc.statsEntries = [
        {
          type: "candidate-pair",
          id: "pair-1",
          selected: true,
          nominated: true,
          state: "succeeded",
          localCandidateId: "local-1",
        },
        { type: "local-candidate", id: "local-1", candidateType: "srflx" },
      ]
      expect(await rtc.getSelectedCandidateKind()).toBe("srflx")
    })

    it("returns 'unknown' when no pair has been nominated", async () => {
      const { rtc, pc } = await openRtc()
      pc.statsEntries = [
        {
          type: "candidate-pair",
          id: "pair-1",
          nominated: false,
          state: "in-progress",
          localCandidateId: "local-1",
        },
        { type: "local-candidate", id: "local-1", candidateType: "host" },
      ]
      expect(await rtc.getSelectedCandidateKind()).toBe("unknown")
    })

    it("returns 'unknown' when getStats() throws", async () => {
      const { rtc, pc } = await openRtc()
      pc.statsThrows = true
      expect(await rtc.getSelectedCandidateKind()).toBe("unknown")
    })

    it("returns 'unknown' when the local-candidate row is missing", async () => {
      const { rtc, pc } = await openRtc()
      pc.statsEntries = [
        {
          type: "candidate-pair",
          id: "pair-1",
          selected: true,
          nominated: true,
          state: "succeeded",
          localCandidateId: "missing-id",
        },
      ]
      expect(await rtc.getSelectedCandidateKind()).toBe("unknown")
    })
  })

  // ---------------------------------------------------------------------------
  // Mid-session reconnect (ADR-0021 hardening) — W1
  // ---------------------------------------------------------------------------

  describe("mid-session reconnect", () => {
    function makeReconnectable(reconnectBackoffMs: readonly number[] = [5, 10, 20]) {
      const sigs: FakeSignaling[] = []
      const pcs: FakePeerConnection[] = []
      const rtc = new TransportRtc({
        signalingUrl: "wss://signaling.test/signaling",
        rendezvousId: "room-1",
        signalingRoomDescriptor: ROOM_DESCRIPTOR,
        signalingPrivateKey: SIGNALING_PRIVATE_KEY,
        deviceId: "dev-1",
        role: "mobile",
        reconnectBackoffMs,
        reconnectRandom: () => 0.999_999,
        disconnectedGraceMs: 0,
        healthyResetMs: 0,
        // These tests exercise the full teardown/backoff ladder, so disable
        // the ICE-restart fast path — an ICE failure escalates straight to a
        // reconnect, matching the pre-ICE-restart behavior they assert.
        iceRestartMaxAttempts: 0,
        peerConnectionFactory: () => {
          const pc = new FakePeerConnection()
          pcs.push(pc)
          return pc as unknown as RTCPeerConnection
        },
        signalingClientFactory: () => {
          const sig = new FakeSignaling()
          sigs.push(sig)
          return sig as unknown as SignalingClient
        },
      })
      activeRtcs.add(rtc)
      return { rtc, sigs, pcs }
    }

    async function drivePeerOpen(sigs: FakeSignaling[], pcs: FakePeerConnection[]): Promise<void> {
      // queueMicrotask in FakeSignaling.connect + the offer/setLocalDescription
      // awaits all flush within a short real-timer wait.
      await new Promise((r) => setTimeout(r, 5))
      const i = pcs.length - 1
      sigs[sigs.length - 1].emitEnvelope(
        envelope("rtc:answer", { sdp: "v=0\r\nmock-answer" } as RtcAnswerBody)
      )
      await new Promise((r) => setTimeout(r, 5))
      pcs[i].channels[0].open()
      await new Promise((r) => setTimeout(r, 0))
    }

    it("RECONNECT_BACKOFF_MS is monotonically increasing and caps at 30s", () => {
      expect(RECONNECT_BACKOFF_MS.length).toBeGreaterThanOrEqual(5)
      for (let i = 1; i < RECONNECT_BACKOFF_MS.length; i++) {
        expect(RECONNECT_BACKOFF_MS[i]).toBeGreaterThan(RECONNECT_BACKOFF_MS[i - 1])
      }
      expect(RECONNECT_BACKOFF_MS[RECONNECT_BACKOFF_MS.length - 1]).toBe(30_000)
      expect(RECONNECT_BACKOFF_MS[0]).toBe(1_000)
    })

    it("mid-session DataChannel.close transitions to 'reconnecting' (not 'failed')", async () => {
      const { rtc, sigs, pcs } = makeReconnectable()
      const connect = rtc.connect()
      await drivePeerOpen(sigs, pcs)
      await connect
      expect(rtc.getState()).toBe("open")

      pcs[0].channels[0].close()
      expect(rtc.getState()).toBe("reconnecting")
    })

    it("schedules a fresh handshake after the configured backoff", async () => {
      const { rtc, sigs, pcs } = makeReconnectable([10, 20])
      const connect = rtc.connect()
      await drivePeerOpen(sigs, pcs)
      await connect

      pcs[0].channels[0].close()
      expect(rtc.getState()).toBe("reconnecting")
      expect(pcs.length).toBe(1)
      expect(sigs.length).toBe(1)

      // Wait for first backoff (10ms) + microtask drain.
      await new Promise((r) => setTimeout(r, 20))

      // A new peer + signaling pair must have been created.
      expect(pcs.length).toBe(2)
      expect(sigs.length).toBe(2)
      // The new cycle sent a fresh offer over the new signaling instance.
      expect(sigs[1].sent.some((m) => m.kind === "rtc:offer")).toBe(true)
    })

    it("successful reconnect resets the attempt counter", async () => {
      const { rtc, sigs, pcs } = makeReconnectable([5, 50, 500])
      const connect = rtc.connect()
      await drivePeerOpen(sigs, pcs)
      await connect

      // First drop → backoff tier 0 (5ms).
      pcs[0].channels[0].close()
      await new Promise((r) => setTimeout(r, 15))
      // Second cycle's DC opens.
      await drivePeerOpen(sigs, pcs)
      expect(rtc.getState()).toBe("open")

      // Second drop should again use tier 0 (5ms). If the counter had not
      // reset, this drop would schedule for 50ms and the assertion below
      // would fail.
      pcs[1].channels[0].close()
      await new Promise((r) => setTimeout(r, 15))
      expect(pcs.length).toBe(3)
    })

    it("zero-length backoff schedule fails immediately on first drop", async () => {
      const { rtc, sigs, pcs } = makeReconnectable([])
      const connect = rtc.connect()
      await drivePeerOpen(sigs, pcs)
      await connect

      pcs[0].channels[0].close()
      expect(rtc.getState()).toBe("failed")
    })

    it("close() during reconnect cancels the backoff timer", async () => {
      const { rtc, sigs, pcs } = makeReconnectable([200])
      const connect = rtc.connect()
      await drivePeerOpen(sigs, pcs)
      await connect

      pcs[0].channels[0].close()
      expect(rtc.getState()).toBe("reconnecting")

      rtc.close()
      expect(rtc.getState()).toBe("closed")

      // Wait past the would-be backoff and assert no new peer was created.
      await new Promise((r) => setTimeout(r, 250))
      expect(pcs.length).toBe(1)
      expect(sigs.length).toBe(1)
    })

    it("reconnectNow() from 'open' state bypasses backoff and reopens", async () => {
      const { rtc, sigs, pcs } = makeReconnectable([10_000])
      const connect = rtc.connect()
      await drivePeerOpen(sigs, pcs)
      await connect

      expect(rtc.reconnectNow()).toBe("started")
      // Should NOT wait the 10s backoff; new peer is created immediately.
      await new Promise((r) => setTimeout(r, 5))
      expect(pcs.length).toBe(2)
      expect(sigs.length).toBe(2)
    })

    it("reconnectNow() from 'reconnecting' state cancels the pending timer", async () => {
      const { rtc, sigs, pcs } = makeReconnectable([10_000])
      const connect = rtc.connect()
      await drivePeerOpen(sigs, pcs)
      await connect

      pcs[0].channels[0].close()
      expect(rtc.getState()).toBe("reconnecting")

      expect(rtc.reconnectNow()).toBe("started")
      // Cycle 2 should start without waiting the 10s backoff.
      await new Promise((r) => setTimeout(r, 5))
      expect(pcs.length).toBe(2)
    })

    it("reconnectNow() from 'failed' state restarts the connection", async () => {
      const { rtc, sigs, pcs } = makeReconnectable([])
      const connect = rtc.connect()
      await drivePeerOpen(sigs, pcs)
      await connect

      pcs[0].channels[0].close()
      expect(rtc.getState()).toBe("failed")

      expect(rtc.reconnectNow()).toBe("started")
      await new Promise((r) => setTimeout(r, 5))
      expect(pcs.length).toBe(2)
      expect(sigs.length).toBe(2)
    })

    it("reconnectNow() during in-flight negotiation returns 'busy' without a no-op restart (F3)", async () => {
      const { rtc, sigs, pcs } = makeReconnectable()
      void rtc.connect().catch(() => {})
      // Wait just past queueMicrotask so state=negotiating.
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("negotiating")
      const pcsBefore = pcs.length
      const sigsBefore = sigs.length
      // ADR-0021 F3: an action is already in flight, so this reports 'busy'
      // (NOT the old 'true' that lied "reconnect started") and — crucially —
      // does not consume the throttle window.
      expect(rtc.reconnectNow()).toBe("busy")
      await new Promise((r) => setTimeout(r, 5))
      // No fresh peer/signaling were created — the existing in-flight
      // attempt is allowed to settle.
      expect(pcs.length).toBe(pcsBefore)
      expect(sigs.length).toBe(sigsBefore)
    })

    it("reconnectNow() 'busy' does not burn the throttle window (F3)", async () => {
      const { rtc, sigs, pcs } = makeReconnectable([10_000])
      void rtc.connect().catch(() => {})
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("negotiating")
      // Click during negotiation → busy, throttle NOT consumed.
      expect(rtc.reconnectNow()).toBe("busy")
      // Let the handshake open.
      await drivePeerOpen(sigs, pcs)
      // A genuine reconnect from 'open' immediately after must still fire —
      // the earlier 'busy' must not have started the 5s throttle clock.
      expect(rtc.reconnectNow()).toBe("started")
      rtc.close()
    })

    it("reconnectNow() throttles repeated calls within the 5s window", async () => {
      const { rtc, sigs, pcs } = makeReconnectable([10_000])
      const connect = rtc.connect()
      await drivePeerOpen(sigs, pcs)
      await connect

      // First call fires and consumes the throttle window.
      expect(rtc.reconnectNow()).toBe("started")
      // Drive the fresh cycle back to 'open' so the SECOND call is evaluated
      // from a settled state — otherwise the in-flight handshake would report
      // 'busy' (which, by design, doesn't consume the throttle) and we'd never
      // reach the throttle branch.
      await drivePeerOpen(sigs, pcs)
      expect(rtc.getState()).toBe("open")
      // Second call within the 5s spacing window from a settled state → throttled.
      expect(rtc.reconnectNow()).toBe("throttled")
      await new Promise((r) => setTimeout(r, 10))
      // The throttled call must not have started cycle 3.
      expect(pcs.length).toBe(2)
      rtc.close()
    })

    it("ICE failure mid-session triggers reconnect, not failed", async () => {
      const { rtc, sigs, pcs } = makeReconnectable([1000])
      const connect = rtc.connect()
      await drivePeerOpen(sigs, pcs)
      await connect

      pcs[0].setIceState("failed")
      expect(rtc.getState()).toBe("reconnecting")
    })

    it("ICE failure during negotiation goes to failed (not reconnect)", async () => {
      const { rtc, sigs, pcs } = makeReconnectable()
      // connect() will reject when fail() runs — swallow it so the
      // unhandled-rejection guard doesn't fail the test.
      const connect = rtc.connect().catch(() => undefined)
      await new Promise((r) => setTimeout(r, 5))
      // We are in 'negotiating' state — ICE failure here is a hard fail.
      pcs[0].setIceState("failed")
      expect(rtc.getState()).toBe("failed")
      await connect
      // No reconnect was scheduled (sigs/pcs counts unchanged after delay).
      await new Promise((r) => setTimeout(r, 20))
      expect(pcs.length).toBe(1)
      expect(sigs.length).toBe(1)
    })

    it("pending RPCs reject with a 'reset' error when reconnecting", async () => {
      const { rtc, sigs, pcs } = makeReconnectable([1000])
      const connect = rtc.connect()
      await drivePeerOpen(sigs, pcs)
      await connect

      const pending = rtc.call("never-replies")
      pcs[0].channels[0].close()
      await expect(pending).rejects.toThrow(/reset/i)
      expect(rtc.getState()).toBe("reconnecting")
    })
  })

  // ---------------------------------------------------------------------------
  // True ICE restart (ADR-0021) — renegotiate on the live peer
  // ---------------------------------------------------------------------------

  describe("ICE restart", () => {
    function makeIceRestartable(
      opts: {
        iceRestartTimeoutMs?: number
        iceRestartMaxAttempts?: number
        reconnectBackoffMs?: readonly number[]
        disconnectedGraceMs?: number
      } = {}
    ) {
      const sigs: FakeSignaling[] = []
      const pcs: FakePeerConnection[] = []
      const rtc = new TransportRtc({
        signalingUrl: "wss://signaling.test/signaling",
        rendezvousId: "room-1",
        signalingRoomDescriptor: ROOM_DESCRIPTOR,
        signalingPrivateKey: SIGNALING_PRIVATE_KEY,
        deviceId: "dev-1",
        role: "mobile",
        iceRestartTimeoutMs: opts.iceRestartTimeoutMs ?? 50,
        iceRestartMaxAttempts: opts.iceRestartMaxAttempts ?? 2,
        reconnectBackoffMs: opts.reconnectBackoffMs ?? [1000],
        disconnectedGraceMs: opts.disconnectedGraceMs ?? 0,
        healthyResetMs: 0,
        reconnectRandom: () => 0.999_999,
        peerConnectionFactory: () => {
          const pc = new FakePeerConnection()
          pcs.push(pc)
          return pc as unknown as RTCPeerConnection
        },
        signalingClientFactory: () => {
          const sig = new FakeSignaling()
          sigs.push(sig)
          return sig as unknown as SignalingClient
        },
      })
      activeRtcs.add(rtc)
      return { rtc, sigs, pcs }
    }

    async function open(sigs: FakeSignaling[], pcs: FakePeerConnection[]): Promise<void> {
      await new Promise((r) => setTimeout(r, 5))
      const i = pcs.length - 1
      sigs[sigs.length - 1].emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
      await new Promise((r) => setTimeout(r, 5))
      pcs[i].channels[0].open()
      await new Promise((r) => setTimeout(r, 0))
    }

    it("re-offers with iceRestart on the same peer and stays open", async () => {
      const { rtc, sigs, pcs } = makeIceRestartable()
      const connect = rtc.connect()
      await open(sigs, pcs)
      await connect

      pcs[0].setIceState("failed")
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("open")
      expect(pcs).toHaveLength(1)
      expect(pcs[0].offerOptions.some((o) => o?.iceRestart === true)).toBe(true)
      // hello + initial offer + restart offer.
      expect(sigs[0].sent.filter((m) => m.kind === "rtc:offer")).toHaveLength(2)
      rtc.close()
    })

    it.each(["offer", "description", "reject"])(
      "ignores a stale restart after a new peer opens (%s)",
      async (stage) => {
        const { rtc, sigs, pcs } = makeIceRestartable({ iceRestartTimeoutMs: 1000 })
        const connected = rtc.connect()
        await open(sigs, pcs)
        await connected
        let finish!: () => void
        const gate = new Promise<void>((resolve) => {
          finish = resolve
        })
        const setLocal = jest.spyOn(pcs[0], "setLocalDescription")
        if (stage === "description") setLocal.mockImplementationOnce(() => gate)
        else {
          jest.spyOn(pcs[0], "createOffer").mockImplementationOnce(async () => {
            await gate
            if (stage === "reject") throw new Error("retired pc")
            return { type: "offer", sdp: "retired pc" }
          })
        }
        pcs[0].setIceState("failed")
        await Promise.resolve()
        rtc.close()
        const replacement = rtc.connect()
        await open(sigs, pcs)
        await replacement
        finish()
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(rtc.getState()).toBe("open")
        expect(sigs[1].sent.filter((m) => m.kind === "rtc:offer")).toHaveLength(1)
        expect(setLocal).toHaveBeenCalledTimes(stage === "description" ? 1 : 0)
      }
    )

    it("cancels recovery when a transient disconnect heals within the 5s grace phase", async () => {
      const { rtc, sigs, pcs } = makeIceRestartable({ disconnectedGraceMs: 20 })
      const connect = rtc.connect()
      await open(sigs, pcs)
      await connect

      pcs[0].setIceState("disconnected")
      await new Promise((r) => setTimeout(r, 5))
      pcs[0].setIceState("connected")
      await new Promise((r) => setTimeout(r, 25))

      expect(pcs[0].offerOptions.some((o) => o?.iceRestart === true)).toBe(false)
      expect(rtc.getState()).toBe("open")
    })

    it("escalates to a full reconnect after the restart budget on a flapping link", async () => {
      const { rtc, sigs, pcs } = makeIceRestartable({ iceRestartMaxAttempts: 2 })
      const connect = rtc.connect()
      await open(sigs, pcs)
      await connect

      // Flap 1: failed → restart (attempt 1), then ICE recovers.
      pcs[0].setIceState("failed")
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("open")
      pcs[0].setIceState("connected")

      // Flap 2: failed → restart (attempt 2), then ICE recovers.
      pcs[0].setIceState("failed")
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("open")
      pcs[0].setIceState("connected")

      // Flap 3: budget exhausted → full teardown reconnect.
      pcs[0].setIceState("failed")
      expect(rtc.getState()).toBe("reconnecting")
      expect(pcs[0].offerOptions.filter((o) => o?.iceRestart === true)).toHaveLength(2)
      rtc.close()
    })

    it("escalates to a full reconnect when the ICE restart times out", async () => {
      const { rtc, sigs, pcs } = makeIceRestartable({
        iceRestartTimeoutMs: 20,
        reconnectBackoffMs: [10_000],
      })
      const connect = rtc.connect()
      await open(sigs, pcs)
      await connect

      pcs[0].setIceState("failed")
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("open") // restart in flight
      // No recovery → watchdog fires → full teardown → reconnecting.
      await new Promise((r) => setTimeout(r, 40))
      expect(rtc.getState()).toBe("reconnecting")
      rtc.close()
    })

    it("skips ICE restart entirely when iceRestartMaxAttempts is 0", async () => {
      const { rtc, sigs, pcs } = makeIceRestartable({ iceRestartMaxAttempts: 0 })
      const connect = rtc.connect()
      await open(sigs, pcs)
      await connect

      pcs[0].setIceState("failed")
      expect(rtc.getState()).toBe("reconnecting")
      expect(pcs[0].offerOptions.some((o) => o?.iceRestart === true)).toBe(false)
      rtc.close()
    })

    it("a fresh DataChannel open resets the restart budget", async () => {
      const { rtc, sigs, pcs } = makeIceRestartable({
        iceRestartMaxAttempts: 1,
        reconnectBackoffMs: [5],
      })
      const connect = rtc.connect()
      await open(sigs, pcs)
      await connect

      // Spend the budget (attempt 1), recover, then exhaust → full reconnect.
      pcs[0].setIceState("failed")
      await new Promise((r) => setTimeout(r, 5))
      pcs[0].setIceState("connected")
      pcs[0].setIceState("failed")
      expect(rtc.getState()).toBe("reconnecting")

      // The backoff reconnect opens a brand-new peer; its DC open resets the
      // budget so ICE restart is available again on the fresh peer.
      await open(sigs, pcs)
      expect(rtc.getState()).toBe("open")
      expect(pcs).toHaveLength(2)
      pcs[1].setIceState("failed")
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("open")
      expect(pcs[1].offerOptions.some((o) => o?.iceRestart === true)).toBe(true)
      rtc.close()
    })
  })
  describe("relay data lane (ADR-0170)", () => {
    const hostHello = (relay = true) => envelope("hello", { deviceId: "host", relay }, 1)

    it.each([
      [false, true, false],
      [true, false, false],
      [true, true, true],
    ])("negotiates binary with relay %s and peer %s", async (relay, peer, useBinary) => {
      const { rtc, sig } = makeRtc({ p2p: false })
      const sendBinaryData = jest.fn(async () => {})
      Object.assign(sig, { isBinaryDataLaneReady: () => relay, sendBinaryData })
      const connected = rtc.connect()
      await Promise.resolve()
      expect((sig.sent[0].body as { relayBinaryData?: boolean }).relayBinaryData === true).toBe(
        relay
      )
      sig.emitEnvelope(envelope("hello", { relay: true, ...(peer && { relayBinaryData: true }) }))
      await connected
      expect(sendBinaryData.mock.calls.length > 0).toBe(useBinary)
      expect(sig.sent.some(({ kind }) => kind === "data")).toBe(!useBinary)
    })

    it("chunks escape-heavy RPCs before sending JSON relay envelopes", async () => {
      const { rtc, sig } = makeRtc({ p2p: false })
      const connected = rtc.connect()
      await Promise.resolve()
      sig.emitEnvelope(hostHello())
      await connected
      const message = '"'.repeat(16_000)
      const answer = rtc.call("write", { message })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const reassembler = new RtcChunkReassembler()
      for (const { kind, body } of sig.sent) {
        if (kind !== "data") continue
        expect(new TextEncoder().encode(JSON.stringify(body)).byteLength).toBeLessThanOrEqual(32768)
        const result = reassembler.accept((body as { text: string }).text)
        if (result.kind !== "message" || !result.messageId) continue
        const request = JSON.parse(reassembler.decode(result))
        expect(request.params).toEqual({ message })
        sig.emitEnvelope(
          envelope("data", { text: JSON.stringify({ id: request.id, ok: true, result: "ok" }) })
        )
      }
      await expect(answer).resolves.toBe("ok")
    })

    it.each([true, false])(
      "keeps the relay-only deadline across reconnect (hello sent %s)",
      async (helloSent) => {
        jest.useFakeTimers()
        try {
          const { rtc, sig } = makeRtc({
            p2p: false,
            peerWaitTimeoutMs: 12000,
            relayHandshakeTimeoutMs: 12000,
          })
          if (!helloSent) sig.peersOnSubscribe = []
          const failure = rtc.connect().catch((error: unknown) => error)
          await jest.advanceTimersByTimeAsync(8000)
          expect(sig.sent.some((message) => message.kind === "hello")).toBe(helloSent)
          for (const listener of sig.listeners.state) listener("reconnecting")
          for (const listener of sig.listeners.subscribed) listener({ peers: [] })
          await jest.advanceTimersByTimeAsync(3999)
          expect(rtc.getState()).toBe("awaiting-peer")
          await jest.advanceTimersByTimeAsync(1)
          expect(rtc.getState()).toBe("failed")
          expect(await failure).toBeInstanceOf(Error)
          expect(sig.closed).toBe(true)
        } finally {
          jest.useRealTimers()
        }
      }
    )

    it("keeps direct RPCs open during a late relay refusal and resumes events after quota reset", async () => {
      jest.useFakeTimers()
      try {
        const { rtc, sig, pcs } = makeRtc()
        const connected = rtc.connect()
        await jest.advanceTimersByTimeAsync(0)
        sig.emitEnvelope(hostHello())
        await connected
        const relayed = rtc.call("write").catch((error: unknown) => error)
        await jest.advanceTimersByTimeAsync(0)
        const dc = pcs[0].channels[0]
        dc.open()
        const direct = rtc.call("read")
        const refusal = {
          code: RELAY_QUOTA_EXCEEDED_CODE,
          message: "retry_after_ms=9000",
          retryAfterMs: 1000,
          lane: "data",
          scope: "room",
        }
        for (const listener of sig.listeners.error) listener(refusal)
        expect(rtc.getRelayQuotaResetAt()).toBe(Date.now() + 1000)
        expect(await relayed).toMatchObject({ name: "RtcRelayQuotaError", outcome: "unknown" })
        const stateChanged = jest.fn()
        rtc.onStateChange(stateChanged)
        for (const listener of sig.listeners.error) listener(refusal)
        expect(stateChanged).not.toHaveBeenCalled()
        const request = dc.sent
          .map((text) => JSON.parse(text))
          .find((item) => item.method === "read")
        dc.push({ id: request.id, ok: true, result: 42 })
        await expect(direct).resolves.toBe(42)
        dc.close()
        expect(rtc.getCarrier()).toBeNull()
        const before = sig.sent.length
        await jest.advanceTimersByTimeAsync(1000)
        expect(rtc.getCarrier()).toBe("relay")
        expect(
          sig.sent.slice(before).some(({ body }) => JSON.stringify(body).includes("event-resume"))
        ).toBe(true)
      } finally {
        jest.useRealTimers()
      }
    })

    it("opens over the relay the moment the Host acknowledges, before any DataChannel", async () => {
      const { rtc, sig, pcs } = makeRtc()
      const connect = rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      // hello went out first and carries the relay + relayMux opt-in.
      expect(sig.sent[0]).toEqual({
        kind: "hello",
        body: { deviceId: "dev-1", relay: true, relayMux: true },
      })
      // ICE is in flight (P2P on by default) but nothing is open yet.
      expect(pcs).toHaveLength(1)
      expect(rtc.getState()).toBe("negotiating")
      expect(rtc.getCarrier()).toBeNull()

      sig.emitEnvelope(hostHello())
      await connect
      expect(rtc.getState()).toBe("open")
      expect(rtc.getCarrier()).toBe("relay")
      // The event cursor handshake went over the relay as a data envelope.
      const resume = sig.sent.find(
        (m) =>
          m.kind === "data" && String((m.body as { text?: string }).text).includes("event-resume")
      )
      expect(resume).toBeDefined()
      rtc.close()
    })

    it("opens bounded relayMux virtual channels for terminal, worker, and degraded RFB (D2.1)", async () => {
      const { rtc, sig } = makeRtc()
      const connect = rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      sig.emitEnvelope(envelope("hello", { deviceId: "host", relay: true, relayMux: true }, 1))
      await connect

      const term = rtc.getTerminalDataChannel()
      expect(term).not.toBeNull()
      expect(term?.label).toBe("cognia.terminal")

      const rfb = rtc.openRfbDataChannel() as unknown as {
        label: string
        degradedRfb?: boolean
        rfbFpsCap?: number
      } | null
      expect(rfb).not.toBeNull()
      expect(rfb?.label).toBe("cognia.rfb")
      expect(rfb?.degradedRfb).toBe(true)
      expect(rfb?.rfbFpsCap).toBe(4)

      const worker = rtc.openWorkerMuxChannel()
      expect(worker).not.toBeNull()
      expect(worker?.label).toBe("cognia.worker")

      const muxOpens = sig.sent.filter(
        (m) => m.kind === "data" && typeof (m.body as { mux?: unknown }).mux === "object"
      )
      expect(muxOpens.length).toBeGreaterThanOrEqual(3)
      rtc.close()
    })

    it("subscribes over the relay too, and re-asks with the whole set on a fresh lane", async () => {
      const { rtc, sig } = makeRtc()
      rtc.subscribe("external-agent://stdout", () => {})
      const connect = rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      sig.emitEnvelope(hostHello())
      await connect

      const relayed = sig.sent
        .filter((m) => m.kind === "data")
        .map((m) => JSON.parse((m.body as { text: string }).text) as { kind: string })
      const subscribe = relayed.findIndex((f) => f.kind === "event-subscribe")
      expect(relayed[subscribe]).toEqual({
        kind: "event-subscribe",
        mode: "add",
        channels: ["external-agent://stdout"],
      })
      expect(subscribe).toBeLessThan(relayed.findIndex((f) => f.kind === "event-resume"))

      // The relay's answer is honoured the same way the DataChannel's is.
      sig.emitEnvelope(
        envelope(
          "data",
          {
            text: JSON.stringify({
              kind: "event-subscribed",
              channels: ["external-agent://stdout"],
              rejected: [],
            }),
          },
          2
        )
      )
      // A minute-long budget: only the answer, never the timeout, can settle it
      // inside the test's own deadline.
      await expect(rtc.whenSubscribed(["external-agent://stdout"], 60_000)).resolves.toBeUndefined()
      rtc.close()
    })

    it("carries an RPC as data envelopes and resolves from a relayed response", async () => {
      const { rtc, sig } = makeRtc()
      const connect = rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      sig.emitEnvelope(hostHello())
      await connect

      const call = rtc.call("sessions_list", { limit: 1 })
      await new Promise((r) => setTimeout(r, 5))
      const rpcFrame = sig.sent.find(
        (m) =>
          m.kind === "data" && String((m.body as { text?: string }).text).includes("sessions_list")
      )
      expect(rpcFrame).toBeDefined()
      const sent = JSON.parse((rpcFrame!.body as { text: string }).text) as { id: string }
      sig.emitEnvelope(
        envelope("data", { text: JSON.stringify({ id: sent.id, ok: true, result: [1] }) }, 2)
      )
      await expect(call).resolves.toEqual([1])
      rtc.close()
    })

    it("withdraws the relay on a quota refusal, fails its waiting RPCs, and offers it back at reset", async () => {
      jest.useFakeTimers({ doNotFake: ["queueMicrotask"] })
      try {
        const { rtc, sig } = makeRtc()
        const connect = rtc.connect()
        await jest.advanceTimersByTimeAsync(5)
        sig.emitEnvelope(hostHello())
        await connect
        const states: string[] = []
        rtc.onStateChange((state) => states.push(state))

        const waiting = rtc.call("sessions_list", { limit: 1 })
        await jest.advanceTimersByTimeAsync(1)
        sig.emitError(RELAY_QUOTA_EXCEEDED_CODE, "room relay quota exhausted; retry_after_ms=60000")

        const error = await waiting.catch((e: unknown) => e)
        expect(error).toBeInstanceOf(RtcRelayQuotaError)
        expect(error).toBeInstanceOf(RtcCarrierError)
        // The session stays up for signalling; only the data carrier is gone.
        expect(rtc.getState()).toBe("open")
        expect(rtc.getCarrier()).toBeNull()
        expect(rtc.getRelayQuotaResetAt()).not.toBeNull()
        await expect(rtc.call("sessions_list")).rejects.toBeInstanceOf(RtcCarrierError)
        const notified = states.length
        expect(notified).toBeGreaterThan(0)

        await jest.advanceTimersByTimeAsync(60_000)
        expect(rtc.getCarrier()).toBe("relay")
        expect(rtc.getRelayQuotaResetAt()).toBeNull()
        expect(states.length).toBeGreaterThan(notified)
        rtc.close()
      } finally {
        jest.useRealTimers()
      }
    })

    it("parses the reset time out of a quota refusal", () => {
      expect(parseRelayQuotaRetryAfterMs("room relay quota exhausted; retry_after_ms=1234")).toBe(
        1234
      )
      expect(parseRelayQuotaRetryAfterMs("room relay quota exhausted")).toBeNull()
    })

    it("delivers relayed events and acks them on the same carrier", async () => {
      const { rtc, sig } = makeRtc()
      const connect = rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      sig.emitEnvelope(hostHello())
      await connect
      const received: unknown[] = []
      rtc.subscribe("claude://session-event", (payload) => received.push(payload))
      sig.emitEnvelope(
        envelope(
          "data",
          {
            text: JSON.stringify({
              kind: "event",
              event: "claude://session-event",
              seq: 7,
              payload: { hello: "relay" },
            }),
          },
          2
        )
      )
      expect(received).toEqual([{ hello: "relay" }])
      const ack = sig.sent.find(
        (m) => m.kind === "data" && String((m.body as { text?: string }).text).includes("event-ack")
      )
      expect(ack).toBeDefined()
      rtc.close()
    })

    it("promotes to the DataChannel when ICE completes and falls back when it drops", async () => {
      const { rtc, sig, pcs } = makeRtc({ reconnectBackoffMs: [5] } as never)
      const connect = rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      sig.emitEnvelope(hostHello())
      await connect
      expect(rtc.getCarrier()).toBe("relay")

      sig.emitEnvelope(envelope("rtc:answer", { sdp: "v=0\r\nmock-answer" } as RtcAnswerBody, 2))
      await new Promise((r) => setTimeout(r, 5))
      pcs[0].channels[0].open()
      expect(rtc.getState()).toBe("open")
      expect(rtc.getCarrier()).toBe("datachannel")

      // The DataChannel dies mid-session: still open, back on the relay, and a
      // fresh P2P attempt is scheduled instead of a full reconnect.
      pcs[0].channels[0].close()
      expect(rtc.getState()).toBe("open")
      expect(rtc.getCarrier()).toBe("relay")
      await new Promise((r) => setTimeout(r, 20))
      expect(pcs.length).toBeGreaterThan(1)
      rtc.close()
    })

    it("a Host that never acknowledges the relay behaves exactly as before", async () => {
      const { rtc, sig, pcs } = makeRtc()
      const connect = rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      expect(rtc.getState()).toBe("negotiating")
      sig.emitEnvelope(envelope("rtc:answer", { sdp: "v=0\r\nmock-answer" } as RtcAnswerBody, 2))
      await new Promise((r) => setTimeout(r, 5))
      pcs[0].channels[0].open()
      await connect
      expect(rtc.getCarrier()).toBe("datachannel")
      rtc.close()
    })

    it("with P2P off, never builds a peer connection and fails if the Host stays silent", async () => {
      const silent = makeRtc({ p2p: false, relayHandshakeTimeoutMs: 10 } as never)
      const failed = silent.rtc.connect()
      await new Promise((r) => setTimeout(r, 30))
      await expect(failed).rejects.toThrow(/relay data lane/)
      expect(silent.pcs).toHaveLength(0)

      const served = makeRtc({ p2p: false } as never)
      const connect = served.rtc.connect()
      await new Promise((r) => setTimeout(r, 5))
      served.sig.emitEnvelope(hostHello())
      await connect
      expect(served.rtc.getCarrier()).toBe("relay")
      expect(served.pcs).toHaveLength(0)
      served.rtc.close()
    })
  })
})

describe("TransportRtc resource and recovery boundaries", () => {
  const resource = {
    kind: "session-media" as const,
    sessionId: "s",
    hash: "a".repeat(64),
    variant: "canonical" as const,
  }
  async function open(p2p = true) {
    const fixture = makeRtc({ p2p })
    const connected = fixture.rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (p2p) fixture.pcs[0].channels[0].open()
    else fixture.sig.emitEnvelope(envelope("hello", { relay: true }))
    await connected
    return { ...fixture, dc: fixture.pcs[0]?.channels[0] }
  }
  function latestBinary(dc: FakeDataChannel) {
    return dc.sent
      .map((raw) => JSON.parse(raw))
      .filter((frame) => frame.kind === "binary-resource")
      .at(-1).id as string
  }

  it.each([
    { mediaType: 1 },
    { totalBytes: -1 },
    { totalBytes: 1.5 },
    { totalBytes: 11 * 1024 * 1024 },
    { totalChunks: 0 },
    { totalChunks: 1.5 },
    { totalChunks: 513 },
  ])("rejects invalid binary metadata %p", async (patch) => {
    const { rtc, dc } = await open()
    const result = rtc.readBinary(resource)
    dc.push({
      kind: "binary-resource-start",
      id: latestBinary(dc),
      mediaType: "image/png",
      totalBytes: 1,
      totalChunks: 1,
      ...patch,
    })
    await expect(result).rejects.toThrow("invalid binary resource metadata")
  })

  it.each([
    { announced: 2, sent: 1, size: 1, bytes: [1], error: "chunk count mismatch" },
    { announced: 1, sent: 1, size: 1, bytes: [1, 2], error: "length mismatch" },
    { announced: 1, sent: 1, size: 2, bytes: [1], error: "length mismatch" },
    { announced: 1, sent: 1, size: 1, bytes: [1], error: "length mismatch", mediaType: "" },
  ])("rejects inconsistent resource framing %p", async (input) => {
    const { rtc, dc } = await open()
    const result = rtc.readBinary(resource)
    const id = latestBinary(dc)
    dc.push({
      kind: "binary-resource-start",
      id,
      mediaType: input.mediaType ?? "image/png",
      totalBytes: input.size,
      totalChunks: input.announced,
    })
    dc.pushBinary(binaryFrame(id, 0, input.sent, input.bytes))
    await expect(result).rejects.toThrow(input.error)
  })

  it("ignores malformed and unsolicited binary input and assembles out of order", async () => {
    const { rtc, dc } = await open()
    dc.pushBinary(new ArrayBuffer(2))
    dc.pushBinary(binaryFrame("00000000-0000-0000-0000-000000000000", 0, 1, [9]))
    dc.push({ kind: "binary-resource-start", id: 7 })
    dc.push({ kind: "binary-resource-start", id: "unknown" })
    const result = rtc.readBinary(resource)
    const id = latestBinary(dc)
    dc.pushBinary(binaryFrame(id, 0, 2, [9]))
    dc.push({
      kind: "binary-resource-start",
      id,
      mediaType: "image/png",
      totalBytes: 2,
      totalChunks: 2,
    })
    dc.pushBinary(binaryFrame(id, 1, 2, [2]))
    dc.pushBinary(binaryFrame(id, 0, 2, [1]))
    await expect(result).resolves.toEqual({
      bytes: Uint8Array.from([1, 2]),
      mediaType: "image/png",
    })
  })

  it.each([true, false])(
    "handles ordinary RPC responses to a binary request (ok=%s)",
    async (ok) => {
      const { rtc, dc } = await open()
      const result = rtc.readBinary(resource)
      dc.push({ id: latestBinary(dc), ok, error: { code: "not_found", message: "missing" } })
      await expect(result).rejects.toThrow(ok ? "unexpected binary resource response" : "missing")
    }
  )

  it("enforces concurrent resource limits and bounds a silent Host", async () => {
    const { rtc, dc } = await open()
    jest.useFakeTimers()
    try {
      const results = Array.from({ length: 8 }, () =>
        rtc.readBinary(resource).catch((error) => error)
      )
      await expect(rtc.readBinary(resource)).rejects.toThrow("too many concurrent binary resources")
      await jest.advanceTimersByTimeAsync(120_000)
      for (const result of results) await expect(result).resolves.toThrow("timed out")
      const next = rtc.readBinary(resource)
      dc.push({ id: latestBinary(dc), ok: false, error: { code: "missing", message: "missing" } })
      await expect(next).rejects.toThrow("missing")
    } finally {
      rtc.close()
      jest.useRealTimers()
    }
  })

  it("rejects binary reads while offline and releases resources during a reconnect", async () => {
    const offline = makeRtc()
    await expect(offline.rtc.readBinary(resource)).rejects.toThrow("not open")
    const { rtc } = await open()
    const read = rtc.readBinary(resource)
    const reconnect = rtc.reconnectNow()
    await expect(read).rejects.toThrow("reset")
    rtc.close()
    void reconnect
  })

  it("decodes binary resources over the relay and ignores invalid relay envelopes", async () => {
    const { rtc, sig } = await open(false)
    sig.emitEnvelope(envelope("data", null))
    sig.emitEnvelope(envelope("data", {}))
    sig.emitEnvelope(envelope("data", { b64: "!" }))
    const result = rtc.readBinary(resource)
    await Promise.resolve()
    const request = sig.sent
      .filter((frame) => frame.kind === "data")
      .map((frame) => JSON.parse((frame.body as { text: string }).text))
      .find((frame) => frame.kind === "binary-resource")
    sig.emitEnvelope(
      envelope("data", {
        text: JSON.stringify({
          kind: "binary-resource-start",
          id: request.id,
          mediaType: "image/png",
          totalBytes: 1,
          totalChunks: 1,
        }),
      })
    )
    const b64 = btoa(String.fromCharCode(...new Uint8Array(binaryFrame(request.id, 0, 1, [255]))))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "")
    sig.emitEnvelope(envelope("data", { b64 }))
    await expect(result).resolves.toEqual({ bytes: Uint8Array.from([255]), mediaType: "image/png" })
  })

  it.each([new Error("send failed"), "send failed"])(
    "preserves send failure for binary resources %p",
    async (error) => {
      const { rtc, sig } = await open(false)
      sig.sendError = error as Error
      await expect(rtc.readBinary(resource)).rejects.toThrow("send failed")
      await expect(rtc.call("ping")).rejects.toThrow("send failed")
    }
  )

  it("rejects an already elapsed RPC deadline before sending", async () => {
    const { rtc, dc } = await open()
    const count = dc.sent.length
    await expect(rtc.call("ping", {}, { deadlineAt: Date.now() - 1 })).rejects.toThrow("timed out")
    expect(dc.sent).toHaveLength(count)
  })

  it("filters malformed event batches and isolates a throwing subscriber", async () => {
    const { rtc, dc } = await open()
    const received = jest.fn()
    rtc.subscribe("topic", () => {
      throw new Error("subscriber failed")
    })
    const detach = rtc.subscribe("topic", received)
    dc.onmessage?.({ data: "{not-json" } as MessageEvent)
    dc.push(null)
    dc.push(5)
    dc.push({ kind: "event-batch", frames: "invalid" })
    dc.push({ id: "unknown", ok: true })
    dc.push({ id: 7 })
    dc.push({
      kind: "event-batch",
      frames: [null, 1, {}, { kind: "event", event: "topic", seq: 1, payload: "ok" }],
    })
    expect(received).toHaveBeenCalledWith("ok")
    detach()
    detach()
  })

  it.each([undefined, -1, 1.5])(
    "fails closed on an authoritative resync without a valid cursor %p",
    async (cursor) => {
      const { rtc, dc } = await open()
      const detach = remoteEventResyncCoordinator.register("*", async () => {})
      dc.push({ kind: "resync_required", cursor })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(rtc.getState()).toBe("failed")
      detach()
    }
  )

  it("serializes authoritative resync and then drains queued events in order", async () => {
    const { rtc, dc } = await open()
    let finish!: () => void
    const resolver = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const detach = remoteEventResyncCoordinator.register("topic", resolver)
    const received = jest.fn()
    rtc.subscribe("topic", received)
    rtc.subscribe("topic", () => {
      throw new Error("subscriber failed")
    })
    dc.push({ kind: "resync_required", domains: ["topic"], cursor: 3 })
    dc.push({ kind: "resync_required", domains: ["topic"], cursor: 3 })
    dc.push({ kind: "event", event: "topic", seq: 5, payload: "fifth" })
    dc.push({ kind: "event", event: "topic", seq: 4, payload: "fourth" })
    await Promise.resolve()
    finish()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(resolver).toHaveBeenCalledTimes(1)
    expect(received.mock.calls.map(([value]) => value)).toEqual([
      { type: "resync_required", domains: ["topic"] },
      "fourth",
      "fifth",
    ])
    detach()
  })
})

describe("TransportRtc lifecycle and backpressure", () => {
  async function open() {
    const fixture = makeRtc({ disconnectedGraceMs: 0 })
    const connected = fixture.rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    fixture.pcs[0].channels[0].open()
    await connected
    return { ...fixture, pc: fixture.pcs[0], dc: fixture.pcs[0].channels[0] }
  }
  it("settles an initial connection when disposed during signaling recovery", async () => {
    const { rtc, sig } = makeRtc()
    const connection = rtc.connect()
    sig.emitError("connect_timeout")
    rtc.close()
    await expect(connection).rejects.toThrow("closing")
    await Promise.resolve()
    await Promise.resolve()
    expect(rtc.getState()).toBe("closed")
  })
  it.each(["close", "auth_failed"])("releases a pending binary read on %s", async (mode) => {
    const { rtc, sig } = await open()
    const pending = rtc.readBinary({
      kind: "session-media",
      sessionId: "s",
      hash: "a".repeat(64),
      variant: "canonical",
    })
    if (mode === "close") rtc.close()
    else sig.emitError(mode)
    await expect(pending).rejects.toBeInstanceOf(RtcCarrierError)
  })
  it("keeps an open carrier usable after a nonfatal signaling error", async () => {
    const { rtc, sig } = await open()
    sig.emitError("rate_limited", "busy")
    expect(rtc.getState()).toBe("open")
    await rtc.connect()
  })
  it("rejects a concurrent connect attempt", async () => {
    const { rtc } = makeRtc()
    const first = rtc.connect().catch((error) => error)
    await expect(rtc.connect()).rejects.toThrow("already in state")
    rtc.close()
    await first
  })
  it("refreshes ICE configuration on the existing peer and exposes terminal channel", async () => {
    const { rtc, pc } = await open()
    const config = { iceServers: [{ urls: "stun:example.test" }] }
    rtc.updateRtcConfiguration(config)
    expect(pc.configuration).toBe(config)
    expect(rtc.getTerminalDataChannel()).toBe(pc.channels[1])
    rtc.updateRtcConfiguration(undefined)
    rtc.close()
    expect(rtc.getTerminalDataChannel()).toBeNull()
  })
  it.each([new Error("socket full"), "socket full"])(
    "reports a DataChannel send error without leaving the RPC pending",
    async (error) => {
      const { rtc, dc } = await open()
      dc.send = () => {
        throw error
      }
      await expect(rtc.call("ping")).rejects.toThrow("socket full")
    }
  )
  it("paces a saturated DataChannel until bufferedamountlow", async () => {
    const { rtc, dc } = await open()
    const channel = dc as unknown as {
      bufferedAmount: number
      addEventListener: (name: string, listener: () => void) => void
      removeEventListener: jest.Mock
    }
    let wake!: () => void
    channel.bufferedAmount = 2 * 1024 * 1024
    channel.addEventListener = (_name, listener) => {
      wake = listener
    }
    channel.removeEventListener = jest.fn()
    const pending = rtc.call("ping")
    expect(dc.sent.some((raw) => JSON.parse(raw).method === "ping")).toBe(false)
    channel.bufferedAmount = 0
    wake()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const sent = dc.sent.map((raw) => JSON.parse(raw)).find((frame) => frame.method === "ping")
    dc.push({ id: sent.id, ok: true, result: "ok" })
    await expect(pending).resolves.toBe("ok")
    expect(channel.removeEventListener).toHaveBeenCalled()
  })
  it("times out saturated DataChannel capacity without sending more frames", async () => {
    const { rtc, dc } = await open()
    const channel = dc as unknown as {
      bufferedAmount: number
      addEventListener: jest.Mock
      removeEventListener: jest.Mock
    }
    channel.bufferedAmount = 2 * 1024 * 1024
    channel.addEventListener = jest.fn()
    channel.removeEventListener = jest.fn()
    jest.useFakeTimers()
    try {
      const pending = rtc.call("ping").catch((error) => error)
      await jest.advanceTimersByTimeAsync(15_000)
      await expect(pending).resolves.toThrow("backpressure timed out")
      expect(channel.removeEventListener).toHaveBeenCalled()
    } finally {
      rtc.close()
      jest.useRealTimers()
    }
  })
  it("fails a disconnected peer connection before opening and recovers failures after opening", async () => {
    const initial = makeRtc()
    const failed = initial.rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    initial.pcs[0].connectionState = "failed"
    initial.pcs[0].onconnectionstatechange?.()
    await expect(failed).rejects.toThrow("peer connection failed")
    const { rtc, pc } = await open()
    pc.connectionState = "failed"
    pc.onconnectionstatechange?.()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pc.offerOptions).toContainEqual({ iceRestart: true })
    rtc.close()
  })
  it("bounds local ICE queue growth and survives an invalid remote candidate", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connecting = rtc.connect().catch((error) => error)
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (let i = 0; i < 257; i++)
      sig.emitEnvelope(envelope("rtc:ice", { candidate: { candidate: `candidate:${i}` } }))
    pcs[0].addIceCandidate = async () => {
      throw new Error("bad ICE")
    }
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "answer" }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    sig.emitEnvelope(envelope("rtc:ice", { candidate: { candidate: "invalid" } }))
    sig.emitEnvelope(envelope("rtc:offer", { sdp: "unexpected" }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    rtc.close()
    await connecting
  })
  it("ignores callbacks from a closed peer after signaling reconnect replaces it", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connected = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const old = pcs[0]
    for (const listener of sig.listeners.state) listener("reconnecting")
    old.fireIceCandidate({ candidate: "old" })
    old.setIceState("closed")
    old.connectionState = "failed"
    old.onconnectionstatechange?.()
    old.channels[0].onopen?.()
    old.channels[0].onclose?.()
    old.channels[0].onerror?.()
    for (const listener of sig.listeners.subscribed) listener({ peers: DESKTOP_PRESENT })
    await new Promise((resolve) => setTimeout(resolve, 0))
    pcs[1].channels[0].open()
    await connected
    expect(sig.sent.filter((frame) => frame.kind === "rtc:ice")).toHaveLength(0)
    rtc.close()
  })
  it("isolates throwing state observers through relay promotion", async () => {
    const { rtc, sig } = await open()
    const detach = rtc.onStateChange(() => {
      throw new Error("observer failed")
    })
    sig.emitEnvelope(envelope("hello", { relay: true }))
    sig.emitEnvelope(envelope("hello", { relay: true }))
    expect(rtc.getState()).toBe("open")
    rtc.close()
    detach()
  })
  it("keeps the DataChannel alive through peer signaling departure", async () => {
    const { rtc, sig } = await open()
    sig.emitPeerLeft("mobile")
    sig.emitPeerJoined("mobile")
    sig.emitPeerLeft("desktop")
    expect(rtc.getState()).toBe("open")
    for (const listener of sig.listeners.state) listener("reconnecting")
    expect(rtc.getCarrier()).toBe("datachannel")
  })
})

describe("TransportRtc session generation and persisted cursors", () => {
  it("ignores a rejected hello from the previous signaling session", async () => {
    const { rtc, sig } = makeRtc({ p2p: false })
    let rejectHello!: (error: Error) => void
    const originalSend = sig.send.bind(sig)
    let first = true
    sig.send = async (kind, body) => {
      if (kind === "hello" && first) {
        first = false
        await new Promise<void>((_resolve, reject) => {
          rejectHello = reject
        })
      } else await originalSend(kind, body)
    }
    const connected = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const listener of sig.listeners.state) listener("reconnecting")
    for (const listener of sig.listeners.subscribed) listener({ peers: DESKTOP_PRESENT })
    rejectHello(new Error("old socket closed"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    sig.emitEnvelope(envelope("hello", { relay: true }))
    await connected
    expect(rtc.getState()).toBe("open")
  })

  it.each([new Error("hello rejected"), "hello rejected"])(
    "fails a current handshake send with %p",
    async (failure) => {
      const { rtc, sig } = makeRtc({ p2p: false })
      sig.sendError = failure as Error
      await expect(rtc.connect()).rejects.toThrow("hello rejected")
    }
  )

  it("rejects an offer generation failure without unhandled async work", async () => {
    const { rtc } = makeRtc({
      peerConnectionFactory: () => {
        const pc = new FakePeerConnection()
        pc.createOffer = async () => {
          throw new Error("offer rejected")
        }
        return pc as unknown as RTCPeerConnection
      },
    })
    await expect(rtc.connect()).rejects.toThrow("offer rejected")
  })

  it("abandons a failed initial peer while its relay carrier remains open", async () => {
    const { rtc, sig, pcs } = makeRtc({ reconnectBackoffMs: [5000] })
    const connected = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    sig.emitEnvelope(envelope("hello", { relay: true }))
    await connected
    sig.emitEnvelope(envelope("rtc:close", { reason: "peer restart" }))
    expect(rtc.getState()).toBe("open")
    expect(rtc.getCarrier()).toBe("relay")
    expect(pcs[0].connectionState).toBe("closed")
  })

  it("waits for a departed relay peer to rejoin without recreating the signaling socket", async () => {
    const { rtc, sig } = makeRtc({ p2p: false })
    const connected = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    sig.emitEnvelope(envelope("hello", { relay: true }))
    await connected
    sig.emitPeerLeft()
    expect(rtc.getState()).toBe("reconnecting")
    sig.emitPeerJoined()
    sig.emitEnvelope(envelope("hello", { relay: true }))
    expect(rtc.getState()).toBe("open")
    expect(sig.closed).toBe(false)
  })

  it("fails closed when the peer explicitly closes a direct connection", async () => {
    const { rtc, sig, pcs } = makeRtc()
    const connected = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    pcs[0].channels[0].open()
    await connected
    sig.emitEnvelope(envelope("rtc:close", {}))
    expect(rtc.getState()).toBe("failed")
  })

  it.each(["7", "-1", "broken"])(
    "resumes from a validated persistent event cursor %s",
    async (stored) => {
      const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
      const storage = { getItem: jest.fn(() => stored), setItem: jest.fn() }
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage })
      try {
        const { rtc, pcs } = makeRtc()
        const connected = rtc.connect()
        await new Promise((resolve) => setTimeout(resolve, 0))
        const dc = pcs[0].channels[0]
        dc.open()
        await connected
        expect(JSON.parse(dc.sent[0])).toEqual({
          kind: "event-resume",
          since: stored === "7" ? 7 : 0,
        })
        dc.push({ kind: "event", event: "topic", seq: 10, payload: "ok" })
        expect(storage.setItem).toHaveBeenCalledWith("cognia:rtc-event-cursor:room-1", "10")
      } finally {
        if (previous) Object.defineProperty(globalThis, "localStorage", previous)
        else Reflect.deleteProperty(globalThis, "localStorage")
      }
    }
  )

  it("keeps event delivery working when persistent cursor storage throws", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: () => {
          throw new Error("blocked")
        },
        setItem: () => {
          throw new Error("quota")
        },
      },
    })
    try {
      const { rtc, pcs } = makeRtc()
      const connected = rtc.connect()
      await new Promise((resolve) => setTimeout(resolve, 0))
      pcs[0].channels[0].open()
      await connected
      const received = jest.fn()
      rtc.subscribe("topic", received)
      pcs[0].channels[0].push({ kind: "event", event: "topic", seq: 10, payload: "ok" })
      expect(received).toHaveBeenCalledWith("ok")
    } finally {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous)
      else Reflect.deleteProperty(globalThis, "localStorage")
    }
  })
})

describe("TransportRtc bounded protocol recovery", () => {
  async function open(opts: Partial<ConstructorParameters<typeof TransportRtc>[0]> = {}) {
    const fixture = makeRtc(opts)
    const pending = fixture.rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (opts.p2p === false) fixture.sig.emitEnvelope(envelope("hello", { relay: true }))
    else fixture.pcs[0].channels[0].open()
    await pending
    return { ...fixture, dc: fixture.pcs[0]?.channels[0] }
  }

  it("bounds concurrent RPCs and releases subscribers when their final listener leaves", async () => {
    const { rtc } = await open()
    const requests = Array.from({ length: 32 }, () => rtc.call("ping").catch((error) => error))
    await expect(rtc.call("overflow")).rejects.toThrow("too many concurrent RPCs")
    const detach = rtc.subscribe("only", () => {})
    detach()
    detach()
    rtc.close()
    for (const request of requests) await expect(request).resolves.toThrow("closing")
  })

  it("ignores detached signaling callbacks delivered after disposal", async () => {
    const { rtc, sig } = makeRtc()
    const pending = rtc.connect().catch((error) => error)
    const subscribed = [...sig.listeners.subscribed][0]
    const joined = [...sig.listeners.peerJoined][0]
    const state = [...sig.listeners.state][0]
    rtc.close()
    subscribed({ peers: DESKTOP_PRESENT })
    joined("desktop")
    state("reconnecting")
    await pending
    expect(rtc.getState()).toBe("closed")
  })

  it("deduplicates empty-room notifications and clears its wait deadline on peer arrival", async () => {
    const { rtc, sig, pcs } = makeRtc({ peerWaitTimeoutMs: 1000 })
    sig.peersOnSubscribe = []
    const connected = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const listener of sig.listeners.subscribed) listener({ peers: [] })
    expect(rtc.getState()).toBe("awaiting-peer")
    sig.emitPeerJoined()
    sig.emitPeerJoined()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pcs).toHaveLength(1)
    pcs[0].channels[0].open()
    await connected
  })

  it.each(["datachannel-error", "ice-closed"])(
    "fails an initial %s and rejects pending connect",
    async (kind) => {
      const { rtc, pcs } = makeRtc()
      const connected = rtc.connect()
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (kind === "datachannel-error") pcs[0].channels[0].onerror?.()
      else pcs[0].setIceState("closed")
      await expect(connected).rejects.toThrow()
    }
  )

  it.each(["datachannel-error", "ice-closed"])("reconnects an open %s", async (kind) => {
    const { rtc, dc, pcs } = await open({ reconnectBackoffMs: [1000], reconnectRandom: () => 0.9 })
    if (kind === "datachannel-error") dc.onerror?.()
    else pcs[0].setIceState("closed")
    expect(rtc.getState()).toBe("reconnecting")
  })

  it("drops partial P2P negotiation after its deadline while the relay stays usable", async () => {
    const { rtc, sig } = makeRtc({ negotiationTimeoutMs: 10, reconnectBackoffMs: [1000] })
    const connected = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    sig.emitEnvelope(envelope("hello", { relay: true }))
    await connected
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(rtc.getState()).toBe("open")
    expect(rtc.getCarrier()).toBe("relay")
  })

  it("does not emit an offer that finishes after its peer was replaced", async () => {
    let finish!: (value: RTCSessionDescriptionInit) => void
    let first = true
    const { rtc, sig } = makeRtc({
      peerConnectionFactory: () => {
        const pc = new FakePeerConnection()
        if (first) {
          first = false
          pc.createOffer = () =>
            new Promise((resolve) => {
              finish = resolve
            })
        }
        return pc as unknown as RTCPeerConnection
      },
    })
    const connected = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const listener of sig.listeners.state) listener("reconnecting")
    for (const listener of sig.listeners.subscribed) listener({ peers: DESKTOP_PRESENT })
    finish({ type: "offer", sdp: "stale" })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(
      sig.sent
        .filter((frame) => frame.kind === "rtc:offer")
        .some((frame) => (frame.body as { sdp: string }).sdp === "stale")
    ).toBe(false)
    sig.emitEnvelope(envelope("hello", { relay: true }))
    await connected
  })

  it("rejects logical sends if the carrier changes between fragments", async () => {
    const { rtc, sig } = await open({ p2p: false })
    const original = sig.send.bind(sig)
    sig.send = async (kind, body) => {
      await original(kind, body)
      if (kind === "data") for (const listener of sig.listeners.state) listener("reconnecting")
    }
    await expect(rtc.call("large", { text: "x".repeat(100_000) })).rejects.toThrow(
      "the signaling connection was lost mid-request"
    )
  })

  it("rejects fragmented DataChannel requests after the channel closes", async () => {
    const { rtc, dc } = await open({ reconnectBackoffMs: [1000] })
    const original = dc.send.bind(dc)
    dc.send = (frame) => {
      original(frame)
      dc.close()
    }
    await expect(rtc.call("large", { text: "x".repeat(100_000) })).rejects.toThrow("reset")
  })

  it("survives constructor identity errors without starting a connection", () => {
    expect(() => makeRtc({ rendezvousId: "wrong" })).toThrow("does not match")
  })

  it("escalates a rejected ICE restart to the reconnect scheduler", async () => {
    const { rtc, pcs } = await open({ disconnectedGraceMs: 0, reconnectBackoffMs: [1000] })
    pcs[0].createOffer = async () => {
      throw new Error("ICE failed")
    }
    pcs[0].setIceState("failed")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rtc.getState()).toBe("reconnecting")
  })

  it("resets recovery budgets only after a healthy open interval", async () => {
    const { rtc, pcs } = await open({ healthyResetMs: 5, disconnectedGraceMs: 0 })
    pcs[0].setIceState("failed")
    await new Promise((resolve) => setTimeout(resolve, 0))
    pcs[0].setIceState("connected")
    await new Promise((resolve) => setTimeout(resolve, 10))
    pcs[0].setIceState("failed")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pcs[0].offerOptions.filter((options) => options?.iceRestart)).toHaveLength(2)
    expect(rtc.getState()).toBe("open")
  })
})

describe("TransportRtc framing and teardown failures", () => {
  async function open() {
    const f = makeRtc()
    const connected = f.rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    f.pcs[0].channels[0].open()
    await connected
    return { ...f, dc: f.pcs[0].channels[0] }
  }

  it("reassembles a fragmented event and acknowledges its logical message", async () => {
    const { rtc, dc } = await open()
    const listener = jest.fn()
    rtc.subscribe("topic", listener)
    const value = "x".repeat(100_000)
    const frames = encodeRtcLogicalMessage(
      JSON.stringify({ kind: "event", event: "topic", seq: 1, payload: value }),
      "00000000-0000-4000-8000-000000000006"
    )
    for (const frame of frames) dc.onmessage?.({ data: frame } as MessageEvent)
    expect(listener).toHaveBeenCalledWith(value)
    expect(dc.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      kind: "chunk/ack",
      messageId: "00000000-0000-4000-8000-000000000006",
    })
    dc.push({ kind: "chunk/ack", messageId: "00000000-0000-4000-8000-000000000006" })
    dc.push({ kind: "chunk/start", messageId: "bad", totalBytes: -1, totalChunks: 1 })
    expect(dc.sent.map((raw) => JSON.parse(raw))).toContainEqual(
      expect.objectContaining({ kind: "chunk/cancel", messageId: "bad" })
    )
  })

  it("accepts browser Blob frames and ignores unsupported message payloads", async () => {
    const { rtc, dc } = await open()
    dc.onmessage?.({ data: new Blob([new Uint8Array([1, 2])]) } as MessageEvent)
    dc.onmessage?.({ data: 17 } as MessageEvent)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rtc.getState()).toBe("open")
  })

  it("finishes close even when browser cleanup APIs throw", async () => {
    const { rtc, sig, pcs, dc } = await open()
    dc.close = () => {
      throw new Error("dc gone")
    }
    pcs[0].channels[1].close = () => {
      throw new Error("terminal gone")
    }
    pcs[0].close = () => {
      throw new Error("pc gone")
    }
    sig.close = () => {
      throw new Error("socket gone")
    }
    rtc.close()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rtc.getState()).toBe("closed")
  })

  it("preserves relay service when failed P2P cleanup throws", async () => {
    const { rtc, sig, pcs } = makeRtc({ reconnectBackoffMs: [5000] })
    const connected = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    sig.emitEnvelope(envelope("hello", { relay: true }))
    await connected
    for (const dc of pcs[0].channels)
      dc.close = () => {
        throw new Error("channel gone")
      }
    pcs[0].close = () => {
      throw new Error("pc gone")
    }
    sig.emitEnvelope(envelope("rtc:close", {}))
    expect(rtc.getState()).toBe("open")
    expect(rtc.getCarrier()).toBe("relay")
  })

  it("reconnects even when peer and socket cleanup throw", async () => {
    const { rtc, dc, sig, pcs } = await open()
    for (const channel of pcs[0].channels)
      channel.close = () => {
        throw new Error("channel gone")
      }
    pcs[0].close = () => {
      throw new Error("pc gone")
    }
    sig.close = () => {
      throw new Error("socket gone")
    }
    dc.onerror?.()
    expect(rtc.getState()).toBe("reconnecting")
    rtc.close()
  })

  it("fails a saturated resync event queue instead of silently dropping updates", async () => {
    const { rtc, dc } = await open()
    let reject!: (error: unknown) => void
    const detach = remoteEventResyncCoordinator.register(
      "topic",
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail
        })
    )
    dc.push({ kind: "resync_required", domains: ["topic"], cursor: 1 })
    for (let seq = 2; seq < 132; seq++)
      dc.push({ kind: "event", event: "topic", seq, payload: seq })
    expect(rtc.getState()).toBe("failed")
    await Promise.resolve()
    reject("resync failed")
    await new Promise((resolve) => setTimeout(resolve, 0))
    detach()
  })

  it("resolves a peer hello while still awaiting occupancy without leaving its wait timer armed", async () => {
    const { rtc, sig } = makeRtc({ p2p: false, peerWaitTimeoutMs: 10 })
    sig.peersOnSubscribe = []
    const connected = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    sig.emitEnvelope(envelope("hello", { relay: true }))
    await connected
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(rtc.getState()).toBe("open")
  })
})

// A channel this side reports `open` can be one the Host never registered: a
// Host that answered an ICE-restart offer with a brand-new peer connection left
// Chrome's channels on a restarted SCTP association without their DCEP OPEN,
// and the Host's WebRTC stack dropped every frame (`Unknown
// PayloadProtocolIdentifier 51`). These pin the two defences.
describe("TransportRtc data-channel liveness and orphaned ICE restarts", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const hostHello = () => envelope("hello", { deviceId: "host", relay: true }, 1)
  /** Poll real timers until `predicate` holds (bounded), so slow CI cannot flake. */
  async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("condition not reached in time")
      await sleep(5)
    }
  }

  type Frame = { kind?: string; nonce?: string; id?: string; method?: string }
  const framesOf = (dc: { sent: string[] }): Frame[] =>
    dc.sent.flatMap((raw) => {
      try {
        return [JSON.parse(raw) as Frame]
      } catch {
        return []
      }
    })
  const probesOf = (dc: { sent: string[] }) =>
    framesOf(dc).filter((frame) => frame.kind === DC_LIVENESS_PING_KIND)

  /** Answer every outstanding probe on `dc`, the way the Host's poll loop does. */
  function answerProbes(
    dc: { sent: string[]; push: (data: unknown) => void },
    answered: Set<string>
  ) {
    for (const probe of probesOf(dc)) {
      if (!probe.nonce || answered.has(probe.nonce)) continue
      answered.add(probe.nonce)
      dc.push({ kind: DC_LIVENESS_PONG_KIND, nonce: probe.nonce })
    }
  }

  async function openOverDataChannel(
    overrides: Partial<ConstructorParameters<typeof TransportRtc>[0]> = {}
  ) {
    const made = makeRtc({
      dcLivenessIntervalMs: 20,
      dcLivenessTimeoutMs: 10,
      reconnectBackoffMs: [60_000],
      ...overrides,
    })
    const connect = made.rtc.connect()
    await sleep(5)
    made.sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody))
    await sleep(5)
    made.pcs[0].channels[0].open()
    await connect
    return made
  }

  it("probes the open main channel and stays open while the Host answers", async () => {
    const { rtc, pcs } = await openOverDataChannel({ dcLivenessTimeoutMs: 500 })
    const main = pcs[0].channels[0]
    const answered = new Set<string>()
    // Answer each probe well inside its budget.
    const deadline = Date.now() + 3_000
    while (probesOf(main).length < 3 && Date.now() < deadline) {
      answerProbes(main, answered)
      await sleep(2)
    }
    answerProbes(main, answered)
    expect(probesOf(main).length).toBeGreaterThanOrEqual(3)
    // Probes go down the main channel only, never the terminal one.
    expect(probesOf(pcs[0].channels[1])).toHaveLength(0)
    expect(rtc.getState()).toBe("open")
    expect(rtc.getCarrier()).toBe("datachannel")
    rtc.close()
  })

  it("never hands a pong to the RPC/event path", async () => {
    const { rtc, pcs } = await openOverDataChannel({ dcLivenessIntervalMs: 0 })
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const events: unknown[] = []
    rtc.subscribe(DC_LIVENESS_PONG_KIND, (payload) => events.push(payload))
    pcs[0].channels[0].push({ kind: DC_LIVENESS_PONG_KIND, nonce: "stray" })
    await sleep(5)
    expect(events).toHaveLength(0)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
    rtc.close()
  })

  it("declares a confirmed channel dead after two unanswered probes and fails its RPCs at once", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const { rtc, pcs } = await openOverDataChannel()
    const main = pcs[0].channels[0]
    // The Host answers the first probe, then goes silent (its peer was rebuilt).
    await waitUntil(() => probesOf(main).length >= 1)
    answerProbes(main, new Set())
    const call = rtc.call("sessions_list", { limit: 1 })
    const started = Date.now()
    await expect(call).rejects.toBeInstanceOf(RtcCarrierError)
    // Well under the 30 s RPC timeout the silent channel used to cost.
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(rtc.getState()).toBe("reconnecting")
    expect(main.readyState).toBe("closed")
    warn.mockRestore()
    rtc.close()
  })

  it("does not count a probe as missed while the Host is still sending on the channel", async () => {
    const { rtc, pcs } = await openOverDataChannel({ dcLivenessTimeoutMs: 150 })
    const main = pcs[0].channels[0]
    await waitUntil(() => probesOf(main).length >= 1)
    answerProbes(main, new Set())
    // From here the Host streams events but its pongs are stuck behind them.
    for (let i = 0; i < 10; i++) {
      main.push({ kind: "event", event: "noop", seq: 0, payload: null })
      await sleep(10)
    }
    expect(rtc.getState()).toBe("open")
    rtc.close()
  })

  it("stops probing a Host that never answers (it predates the probe)", async () => {
    const { rtc, pcs } = await openOverDataChannel()
    const main = pcs[0].channels[0]
    await waitUntil(() => probesOf(main).length >= 3)
    // Several more intervals pass without another probe.
    await sleep(150)
    expect(probesOf(main)).toHaveLength(3)
    expect(rtc.getState()).toBe("open")
    rtc.close()
  })

  it("probes at once when ICE recovers from a restart", async () => {
    const { rtc, pcs } = await openOverDataChannel({
      dcLivenessIntervalMs: 60_000,
      disconnectedGraceMs: 0,
    })
    const main = pcs[0].channels[0]
    pcs[0].setIceState("failed")
    await sleep(5)
    expect(pcs[0].offerOptions.some((options) => options?.iceRestart === true)).toBe(true)
    expect(probesOf(main)).toHaveLength(0)
    pcs[0].setIceState("connected")
    expect(probesOf(main)).toHaveLength(1)
    rtc.close()
  })

  it("falls back to the relay and replays events when the channel dies under a relay session", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const { rtc, sig, pcs } = makeRtc({ dcLivenessIntervalMs: 20, dcLivenessTimeoutMs: 10 })
    const connect = rtc.connect()
    await sleep(5)
    sig.emitEnvelope(hostHello())
    await connect
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody, 2))
    await sleep(5)
    pcs[0].channels[0].open()
    expect(rtc.getCarrier()).toBe("datachannel")
    await waitUntil(() => probesOf(pcs[0].channels[0]).length >= 1)
    answerProbes(pcs[0].channels[0], new Set())
    const resumesBefore = sig.sent.filter(
      (m) =>
        m.kind === "data" && String((m.body as { text?: string }).text).includes("event-resume")
    ).length

    await waitUntil(() => rtc.getCarrier() === "relay")
    expect(rtc.getState()).toBe("open")
    expect(rtc.getCarrier()).toBe("relay")
    const resumesAfter = sig.sent.filter(
      (m) =>
        m.kind === "data" && String((m.body as { text?: string }).text).includes("event-resume")
    ).length
    expect(resumesAfter).toBe(resumesBefore + 1)
    warn.mockRestore()
    rtc.close()
  })

  it("renegotiates a new peer when the Host refuses an ICE restart it has no peer for", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const { rtc, sig, pcs } = await openOverDataChannel({
      dcLivenessIntervalMs: 0,
      disconnectedGraceMs: 0,
      reconnectBackoffMs: [5],
      reconnectRandom: () => 0.5,
    })
    pcs[0].setIceState("failed")
    await sleep(5)
    expect(pcs[0].offerOptions.some((options) => options?.iceRestart === true)).toBe(true)

    sig.emitEnvelope(envelope("rtc:close", { reason: RTC_CLOSE_REASON_RESTART_WITHOUT_PEER }, 3))
    await sleep(5)
    expect(pcs[0].channels[0].readyState).toBe("closed")
    // A brand-new peer connection with fresh channels, not another restart.
    await waitUntil(() => pcs.length === 2 && pcs[1].offerOptions.length > 0)
    expect(pcs[1].channels.map((channel) => channel.label)).toEqual([
      "cognia.signaling",
      "cognia.terminal",
    ])
    expect(pcs[1].offerOptions.every((options) => options?.iceRestart !== true)).toBe(true)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("TransportRtc: Host has no peer to ICE-restart; renegotiating")
    )
    warn.mockRestore()
    rtc.close()
  })

  it("keeps a relay session on the relay when the Host refuses the restart", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const { rtc, sig, pcs } = makeRtc({ dcLivenessIntervalMs: 0, disconnectedGraceMs: 0 })
    const connect = rtc.connect()
    await sleep(5)
    sig.emitEnvelope(hostHello())
    await connect
    sig.emitEnvelope(envelope("rtc:answer", { sdp: "x" } as RtcAnswerBody, 2))
    await sleep(5)
    pcs[0].channels[0].open()
    pcs[0].setIceState("failed")
    await sleep(5)

    sig.emitEnvelope(envelope("rtc:close", { reason: RTC_CLOSE_REASON_RESTART_WITHOUT_PEER }, 3))
    await sleep(5)
    expect(rtc.getState()).toBe("open")
    expect(rtc.getCarrier()).toBe("relay")
    warn.mockRestore()
    rtc.close()
  })
})

describe("non-TUI observation hooks", () => {
  it("delivers complete event metadata from an explicit resume cursor", () => {
    const observer = jest.fn()
    const { rtc } = makeRtc({
      initialEventCursor: 10,
      eventObserver: observer,
      persistEventCursor: false,
    })
    const internal = rtc as unknown as {
      deliverRtcEvent: (event: {
        kind: string
        event: string
        seq: number
        payload: unknown
      }) => void
    }
    internal.deliverRtcEvent({ kind: "event", event: "a", seq: 10, payload: 0 })
    internal.deliverRtcEvent({ kind: "event", event: "a", seq: 11, payload: 1 })
    expect(observer).toHaveBeenCalledTimes(1)
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({ event: "a", seq: 11, payload: 1 })
    )
  })
})

describe("atomic CLI event replay", () => {
  it("drops pre-barrier live frames without dropping the older requested replay", () => {
    const observer = jest.fn()
    const { rtc } = makeRtc({
      initialEventCursor: 5,
      atomicEventWatch: true,
      eventObserver: observer,
      persistEventCursor: false,
    })
    const internal = rtc as unknown as {
      acceptRtcEvents: (
        frames: Array<{ kind: string; event: string; seq: number; payload: unknown }>
      ) => void
      acceptWatchReady: (frame: { cursor: number; channels: string[] }) => void
    }
    internal.acceptRtcEvents([{ kind: "event", event: "a", seq: 20, payload: "early live" }])
    internal.acceptWatchReady({ cursor: 5, channels: ["a"] })
    internal.acceptRtcEvents([{ kind: "event", event: "a", seq: 6, payload: "replay" }])
    internal.acceptRtcEvents([{ kind: "event", event: "a", seq: 20, payload: "live" }])
    expect(observer.mock.calls.map(([frame]) => frame.seq)).toEqual([6, 20])
  })

  it("shares channel seq cursors with sibling lanes via getChannelSeq and advanceChannelSeq", () => {
    const handler = jest.fn()
    const { rtc } = makeRtc({ persistEventCursor: false })
    rtc.subscribe("notification://remote", handler)
    const internal = rtc as unknown as {
      deliverRtcEvent: (event: {
        kind: string
        event: string
        seq: number
        payload: unknown
      }) => void
    }
    expect(rtc.getChannelSeq("notification://remote")).toBe(0)
    rtc.advanceChannelSeq("notification://remote", 5)
    expect(rtc.getChannelSeq("notification://remote")).toBe(5)
    // Duplicate seq=5 from RTC is suppressed after sibling lane advanced cursor.
    internal.deliverRtcEvent({
      kind: "event",
      event: "notification://remote",
      seq: 5,
      payload: { id: "dup" },
    })
    expect(handler).not.toHaveBeenCalled()
    // Next seq=6 delivers and advances getChannelSeq.
    internal.deliverRtcEvent({
      kind: "event",
      event: "notification://remote",
      seq: 6,
      payload: { id: "next" },
    })
    expect(handler).toHaveBeenCalledTimes(1)
    expect(rtc.getChannelSeq("notification://remote")).toBe(6)
  })

  it("uses long-tail P2P retry backoff capped at 15 min and wakes immediately on nudgeP2pUpgrade()", async () => {
    expect(P2P_RETRY_BACKOFF_MS[P2P_RETRY_BACKOFF_MS.length - 1]).toBe(900_000)
    const { rtc, sig, pcs } = makeRtc({
      negotiationTimeoutMs: 5_000,
      reconnectRandom: () => 0.99,
    })
    const connectPromise = rtc.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    sig.emitEnvelope(envelope("hello", { relay: true, relayMux: true }))
    await connectPromise
    expect(rtc.getCarrier()).toBe("relay")
    const beforePcs = pcs.length
    sig.emitEnvelope(envelope("rtc:close", { reason: "ice_failed" }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rtc.nudgeP2pUpgrade()).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pcs.length).toBeGreaterThan(beforePcs)
    rtc.close()
  })
})

describe("TransportRtc request ownership and session resumption", () => {
  const LARGE = { text: "x".repeat(40_000) }
  const frames = (sent: readonly string[]) =>
    sent.map((raw) => JSON.parse(raw) as Record<string, unknown>)
  const relayed = (sig: FakeSignaling) =>
    frames(
      sig.sent
        .filter((message) => message.kind === "data")
        .map((message) => (message.body as { text: string }).text)
    )
  const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
  const hostHello = (extra: Record<string, unknown> = {}) =>
    envelope("hello", { deviceId: "host", relay: true, ...extra })

  /** A data channel whose buffer the test fills and drains. */
  type PacedChannel = FakeDataChannel & { bufferedAmount: number; drain: () => void }
  function paced(dc: FakeDataChannel): PacedChannel {
    const listeners = new Set<() => void>()
    return Object.assign(dc, {
      bufferedAmount: 0,
      addEventListener: (_name: string, listener: () => void) => void listeners.add(listener),
      removeEventListener: (_name: string, listener: () => void) => void listeners.delete(listener),
      drain() {
        ;(dc as PacedChannel).bufferedAmount = 0
        for (const listener of [...listeners]) listener()
      },
    }) as PacedChannel
  }
  async function openDirect(overrides: Parameters<typeof makeRtc>[0] = {}) {
    const fixture = makeRtc(overrides)
    const connected = fixture.rtc.connect()
    await tick()
    const dc = paced(fixture.pcs[0].channels[0])
    dc.open()
    await connected
    return { ...fixture, dc }
  }
  async function openRelay(overrides: Parameters<typeof makeRtc>[0] = {}, hello = hostHello()) {
    const fixture = makeRtc({ p2p: false, ...overrides })
    const connected = fixture.rtc.connect()
    await tick()
    fixture.sig.emitEnvelope(hello)
    await connected
    return fixture
  }
  const lost = (sig: FakeSignaling) => {
    for (const listener of sig.listeners.state) listener("reconnecting")
  }

  describe("R01: an answered request sends nothing more", () => {
    it("drops a request that timed out while it waited for buffer space", async () => {
      const { rtc, dc } = await openDirect()
      dc.bufferedAmount = 2 * 1024 * 1024
      await expect(rtc.call("write", {}, { deadlineAt: Date.now() + 10 })).rejects.toThrow(
        "timed out before it was sent"
      )
      dc.drain()
      await tick()
      expect(frames(dc.sent).some((frame) => frame.method === "write")).toBe(false)
    })

    it("drops a request its caller aborted, and frees its slot at once", async () => {
      const { rtc, dc } = await openDirect()
      dc.bufferedAmount = 2 * 1024 * 1024
      const controller = new AbortController()
      const pending = rtc.call("write", {}, { signal: controller.signal })
      controller.abort(new Error("caller left"))
      await expect(pending).rejects.toThrow("caller left")
      dc.drain()
      await tick()
      expect(frames(dc.sent).some((frame) => frame.method === "write")).toBe(false)
      await expect(rtc.call("write", {}, { signal: controller.signal })).rejects.toThrow(
        "caller left"
      )
    })

    it("marks an aborted request already written to the relay as outcome unknown", async () => {
      const { rtc } = await openRelay()
      const controller = new AbortController()
      const pending = rtc.call("write", {}, { signal: controller.signal })
      await tick()
      const reason = new Error("caller left")
      controller.abort(reason)
      await expect(pending).rejects.toMatchObject({ outcome: "unknown", cause: reason })
      expect(reason).not.toHaveProperty("outcome")
    })

    it("withdraws a half-sent chunked request so the Host never runs it", async () => {
      const { rtc, dc } = await openDirect()
      const send = dc.send.bind(dc)
      dc.send = (frame) => {
        send(frame)
        if (frame.includes("chunk/start")) dc.bufferedAmount = 2 * 1024 * 1024
      }
      await expect(rtc.call("write", LARGE, { deadlineAt: Date.now() + 10 })).rejects.toThrow(
        "timed out before it was sent"
      )
      dc.drain()
      await tick()
      const chunks = frames(dc.sent).filter((frame) => String(frame.kind).startsWith("chunk/"))
      expect(chunks.map((frame) => frame.kind)).toEqual(["chunk/start", "chunk/cancel"])
      expect(chunks[1].messageId).toBe(chunks[0].messageId)
    })

    it("hands the relay a way to revoke a frame that is still queued", async () => {
      const { rtc, sig } = await openRelay()
      let revoked: AbortSignal | undefined
      sig.send = (async (_kind: string, _body: unknown, signal?: AbortSignal) => {
        revoked = signal
        await new Promise(() => undefined)
      }) as typeof sig.send
      await expect(rtc.call("write", {}, { deadlineAt: Date.now() + 10 })).rejects.toThrow(
        "timed out before it was sent"
      )
      expect(revoked?.aborted).toBe(true)
    })
  })

  describe("R02: a lost signaling connection ends what it carried", () => {
    it.each(["json", "binary"])(
      "isolates a refused %s chunk from other relay calls",
      async (mode) => {
        const { rtc, sig } = makeRtc({ p2p: false })
        const binary = mode === "binary"
        const writes: Array<{ frameId: string; kind?: string; method?: string; id?: string }> = []
        const record = (text: string, onFrameSent?: (id: string) => void) => {
          const frameId = `${binary ? "b" : "j"}${writes.length + 1}`
          writes.push({ ...JSON.parse(text), frameId })
          onFrameSent?.(frameId)
        }
        Object.assign(sig, {
          isBinaryDataLaneReady: () => binary,
          async send(
            kind: string,
            body: { text: string },
            _signal?: AbortSignal,
            onFrameSent?: (id: string) => void
          ) {
            if (kind === "data") record(body.text, onFrameSent)
          },
          async sendBinaryData(
            _kind: string,
            bytes: Uint8Array,
            options?: { onFrameSent?: (id: string) => void }
          ) {
            record(new TextDecoder().decode(bytes), options?.onFrameSent)
          },
        })
        const connected = rtc.connect()
        await tick()
        sig.emitEnvelope(hostHello({ relayBinaryData: binary }))
        await connected
        const write = rtc.call("write", LARGE).catch((error: unknown) => error)
        const read = rtc.call("read").catch((error: unknown) => error)
        await tick()
        const chunk = writes.find((frame) => frame.kind === "chunk/data")!
        const request = writes.find((frame) => frame.method === "read")!
        const refuse = (frameId: string) => {
          const refusal = {
            lane: "data",
            scope: "frame",
            frameId,
            code: "frame_too_large",
            message: "refused",
          }
          for (const listener of sig.listeners.error) listener(refusal)
        }
        refuse(chunk.frameId)
        expect(await Promise.race([write, tick()])).toBeInstanceOf(RtcCarrierError)
        refuse(chunk.frameId)
        refuse(`${binary ? "j" : "b"}${request.frameId.slice(1)}`)
        sig.emitEnvelope(
          envelope("data", { text: JSON.stringify({ id: request.id, ok: true, result: 42 }) })
        )
        await expect(read).resolves.toBe(42)
      }
    )

    it("ends every relay call on a connection-wide rate limit even with a frame ID", async () => {
      const { rtc, sig } = await openRelay()
      const calls = [rtc.call("write"), rtc.call("read")].map((p) =>
        p.catch((error: unknown) => error)
      )
      await tick()
      const refusal = {
        lane: "data",
        scope: "connection",
        frameId: "j3",
        code: "rate_limited",
        message: "refused",
      }
      for (const listener of sig.listeners.error) listener(refusal)
      await expect(Promise.race([Promise.all(calls), tick()])).resolves.toEqual([
        expect.any(RtcCarrierError),
        expect.any(RtcCarrierError),
      ])
    })

    it.each(["legacy", "frame", "data", "connection", "peerLeft", "reconnecting"])(
      "ends only the original relay calls after switching to direct (%s)",
      async (scope) => {
        const { rtc, sig, pcs } = await openRelay({ p2p: true })
        const relayed = rtc.call("relay-write").catch((error: unknown) => error)
        await tick()
        const dc = pcs[0].channels[0]
        dc.open()
        const direct = rtc.call("direct-read")
        const request = frames(dc.sent).find((frame) => frame.method === "direct-read")!
        if (scope === "peerLeft") sig.emitPeerLeft()
        else if (scope === "reconnecting") lost(sig)
        else if (scope === "legacy") sig.emitError("frame_too_large", "refused")
        else {
          const rejected = {
            code: "frame_too_large",
            message: "refused",
            ...(scope === "data" ? { lane: "data", scope: "frame" } : { scope }),
          }
          for (const listener of sig.listeners.error) listener(rejected)
        }
        dc.push({ id: request.id, ok: true, result: "ok" })
        await expect(direct).resolves.toBe("ok")
        expect(await Promise.race([relayed, tick()])).toBeInstanceOf(RtcCarrierError)
        expect(rtc.getCarrier()).toBe("datachannel")
      }
    )

    it("preserves a relay RPC when a signal frame or unrelated input is rejected", async () => {
      const { rtc, sig } = await openRelay()
      const pending = rtc.call("read")
      await tick()
      const request = relayed(sig).find((frame) => frame.method === "read")!
      const rejected = {
        code: "frame_too_large",
        message: "refused",
        lane: "signal",
        scope: "frame",
      }
      for (const listener of sig.listeners.error) listener(rejected)
      sig.emitError("peer_role", "unexpected peer role")
      sig.emitEnvelope(
        envelope("data", { text: JSON.stringify({ id: request.id, ok: true, result: 42 }) })
      )
      await expect(pending).resolves.toBe(42)
    })

    it("fails relay requests at once", async () => {
      const { rtc, sig } = await openRelay()
      const pending = rtc.call("never-answered")
      const media = rtc.readBinary({
        kind: "session-media",
        sessionId: "s",
        hash: "a".repeat(64),
        variant: "canonical",
      })
      lost(sig)
      await expect(pending).rejects.toBeInstanceOf(RtcCarrierError)
      await expect(media).rejects.toBeInstanceOf(RtcCarrierError)
      expect(rtc.getState()).toBe("reconnecting")
    })

    it("leaves requests on a live data channel alone", async () => {
      const { rtc, sig, dc } = await openDirect()
      const pending = rtc.call("ping")
      lost(sig)
      const sent = frames(dc.sent).find((frame) => frame.method === "ping")!
      dc.push({ id: sent.id, ok: true, result: "pong" })
      await expect(pending).resolves.toBe("pong")
      expect(rtc.getState()).toBe("open")
    })
  })

  describe("R03: every handshake has its own deadline", () => {
    it.each([
      ["relay only", { p2p: false, relayHandshakeTimeoutMs: 10 }],
      ["with peer to peer", { p2p: true, negotiationTimeoutMs: 10 }],
    ])("reconnects when the Host stays silent the second time (%s)", async (_name, options) => {
      const sigs: FakeSignaling[] = []
      const { rtc } = makeRtc({
        ...options,
        reconnectBackoffMs: [1],
        signalingClientFactory: () => {
          const sig = new FakeSignaling()
          sigs.push(sig)
          return sig as unknown as SignalingClient
        },
      })
      const connected = rtc.connect()
      await tick()
      sigs[0].emitEnvelope(hostHello())
      await connected
      sigs[0].emitPeerLeft()
      expect(rtc.getState()).toBe("reconnecting")
      sigs[0].emitPeerJoined()
      await waitFor(() => sigs.length === 2)
      expect(sigs[0].closed).toBe(true)
      await tick()
      sigs[1].emitEnvelope(hostHello())
      expect(rtc.getState()).toBe("open")
    })

    it("negotiates again after signaling drops a half-done offer", async () => {
      const { rtc, sig, pcs } = await openRelay({ p2p: true })
      expect(pcs).toHaveLength(1)
      lost(sig)
      expect(pcs[0].connectionState).toBe("closed")
      for (const listener of sig.listeners.subscribed) listener({ peers: DESKTOP_PRESENT })
      sig.emitEnvelope(hostHello())
      await tick()
      expect(rtc.getState()).toBe("open")
      expect(pcs).toHaveLength(2)
    })
  })

  it("R04: a manual reconnect silences the signaling client it replaces", async () => {
    const sigs: FakeSignaling[] = []
    const { rtc } = makeRtc({
      p2p: false,
      signalingClientFactory: () => {
        const sig = new FakeSignaling()
        sigs.push(sig)
        return sig as unknown as SignalingClient
      },
    })
    const connected = rtc.connect()
    await tick()
    sigs[0].emitEnvelope(hostHello())
    await connected
    sigs[0].emitPeerLeft()
    expect(rtc.reconnectNow()).toBe("started")
    await tick()
    sigs[1].emitEnvelope(hostHello())
    expect(sigs[0].closed).toBe(true)
    const pending = rtc.call("ping")
    sigs[0].emitError("session_replaced", "evicted")
    lost(sigs[0])
    sigs[0].emitPeerLeft()
    expect(rtc.getState()).toBe("open")
    const sent = relayed(sigs[1]).find((frame) => frame.method === "ping")!
    sigs[1].emitEnvelope(
      envelope("data", { text: JSON.stringify({ id: sent.id, ok: true, result: 1 }) })
    )
    await expect(pending).resolves.toBe(1)
  })

  describe("R06: events before the replay boundary", () => {
    const event = (seq: number) =>
      envelope("data", {
        text: JSON.stringify({ kind: "event", event: "claude://message", seq, payload: seq }),
      })
    const resumed = (barrier: unknown) =>
      envelope("data", { text: JSON.stringify({ kind: "event-resumed", barrier }) })

    it("delivers the replay in order although live frames came first", async () => {
      const { rtc, sig } = await openRelay(
        { initialEventCursor: 10, persistEventCursor: false },
        hostHello({ eventBarrier: true })
      )
      const seen: unknown[] = []
      rtc.subscribe("claude://message", (payload) => seen.push(payload))
      const resume = relayed(sig).find((frame) => frame.kind === "event-resume")!
      expect(resume).toMatchObject({ since: 10, barrier: expect.any(String) })
      sig.emitEnvelope(event(12))
      sig.emitEnvelope(resumed("someone else's"))
      sig.emitEnvelope(event(12))
      expect(seen).toEqual([])
      sig.emitEnvelope(resumed(resume.barrier))
      sig.emitEnvelope(event(11))
      sig.emitEnvelope(event(12))
      sig.emitEnvelope(event(13))
      expect(seen).toEqual([11, 12, 13])
    })

    it("does not wait for a barrier a Host never offered", async () => {
      const { rtc, sig } = await openRelay({ initialEventCursor: 10, persistEventCursor: false })
      const seen: unknown[] = []
      rtc.subscribe("claude://message", (payload) => seen.push(payload))
      expect(relayed(sig).find((frame) => frame.kind === "event-resume")).toEqual({
        kind: "event-resume",
        since: 10,
      })
      sig.emitEnvelope(event(11))
      expect(seen).toEqual([11])
    })

    it("asks again when the rendezvous dropped the resume", async () => {
      jest.useFakeTimers()
      try {
        const { rtc, sig } = makeRtc({ p2p: false, persistEventCursor: false })
        const connected = rtc.connect()
        await jest.advanceTimersByTimeAsync(0)
        sig.emitEnvelope(hostHello({ eventBarrier: true }))
        await connected
        const resumes = () => relayed(sig).filter((frame) => frame.kind === "event-resume")
        await jest.advanceTimersByTimeAsync(10_000)
        expect(resumes()).toHaveLength(2)
        sig.emitEnvelope(resumed(resumes()[1].barrier))
        await jest.advanceTimersByTimeAsync(60_000)
        expect(resumes()).toHaveLength(2)
        rtc.close()
      } finally {
        jest.useRealTimers()
      }
    })
  })

  describe("the lane's event stream", () => {
    const resumed = (barrier: unknown) =>
      envelope("data", { text: JSON.stringify({ kind: "event-resumed", barrier }) })
    const askedFor = (sig: FakeSignaling) =>
      relayed(sig)
        .filter((frame) => frame.kind === "event-resume")
        .at(-1)!.barrier
    function watched(rtc: TransportRtc) {
      const seen: string[] = []
      rtc.onEventStreamChange((state) => seen.push(state))
      return seen
    }

    it("is ready once the Host has replayed what was missed", async () => {
      const fixture = makeRtc({ p2p: false, persistEventCursor: false })
      const seen = watched(fixture.rtc)
      expect(fixture.rtc.getEventStreamState()).toBe("connecting")
      const connected = fixture.rtc.connect()
      await tick()
      fixture.sig.emitEnvelope(hostHello({ eventBarrier: true }))
      await connected
      expect(fixture.rtc.getEventStreamState()).toBe("replaying")
      fixture.sig.emitEnvelope(resumed("someone else's"))
      expect(fixture.rtc.getEventStreamState()).toBe("replaying")
      fixture.sig.emitEnvelope(resumed(askedFor(fixture.sig)))
      expect(fixture.rtc.getEventStreamState()).toBe("ready")
      expect(seen).toEqual(["replaying", "ready"])
      fixture.rtc.close()
    })

    it("is ready as soon as it asked a Host that names no barrier", async () => {
      const { rtc } = await openRelay({ persistEventCursor: false })
      expect(rtc.getEventStreamState()).toBe("ready")
      rtc.close()
      expect(rtc.getEventStreamState()).toBe("connecting")
    })

    it("starts over after the lane was lost, not after it changed carriers", async () => {
      const { rtc, sig, pcs } = await openRelay(
        { p2p: true, persistEventCursor: false },
        hostHello({ eventBarrier: true })
      )
      const seen = watched(rtc)
      sig.emitEnvelope(resumed(askedFor(sig)))
      pcs[0].channels[0].open()
      expect(rtc.getCarrier()).toBe("datachannel")
      pcs[0].channels[0].readyState = "closed"
      pcs[0].channels[0].onclose?.()
      expect(rtc.getCarrier()).toBe("relay")
      expect(seen).toEqual(["ready"])
      lost(sig)
      expect(rtc.getEventStreamState()).toBe("connecting")
      expect(seen).toEqual(["ready", "connecting"])
      rtc.close()
    })

    it("replays while the caller rebuilds what the Host no longer has", async () => {
      let rebuilt!: () => void
      const detach = remoteEventResyncCoordinator.register(
        "sessions",
        () =>
          new Promise<void>((resolve) => {
            rebuilt = resolve
          })
      )
      const { rtc, sig } = await openRelay({ persistEventCursor: false })
      const seen = watched(rtc)
      sig.emitEnvelope(
        envelope("data", {
          text: JSON.stringify({ kind: "resync_required", domains: ["sessions"], cursor: 7 }),
        })
      )
      expect(rtc.getEventStreamState()).toBe("replaying")
      await tick()
      rebuilt()
      await tick()
      expect(seen).toEqual(["replaying", "ready"])
      rtc.close()
      detach()
    })

    it("is gone while the relay's quota is spent", async () => {
      jest.useFakeTimers()
      try {
        const { rtc, sig } = makeRtc({ p2p: false, persistEventCursor: false })
        const connected = rtc.connect()
        await jest.advanceTimersByTimeAsync(0)
        sig.emitEnvelope(hostHello())
        await connected
        const seen = watched(rtc)
        sig.emitError(RELAY_QUOTA_EXCEEDED_CODE, "room relay quota exhausted; retry_after_ms=60000")
        expect(rtc.getEventStreamState()).toBe("connecting")
        await jest.advanceTimersByTimeAsync(60_000)
        expect(seen).toEqual(["connecting", "ready"])
        rtc.close()
      } finally {
        jest.useRealTimers()
      }
    })

    it("tells the other listeners when one throws, and none that left", async () => {
      const fixture = makeRtc({ p2p: false, persistEventCursor: false })
      fixture.rtc.onEventStreamChange(() => {
        throw new Error("listener failed")
      })
      const seen = watched(fixture.rtc)
      const left = jest.fn()
      fixture.rtc.onEventStreamChange(left)()
      const connected = fixture.rtc.connect()
      await tick()
      fixture.sig.emitEnvelope(hostHello())
      await connected
      expect(seen).toEqual(["ready"])
      expect(left).not.toHaveBeenCalled()
      fixture.rtc.close()
    })
  })

  it.each(["onclose", "onerror"] as const)(
    "R07: asks the relay for the events a data channel lost on %s",
    async (handler) => {
      const { rtc, sig, pcs } = await openRelay({
        p2p: true,
        initialEventCursor: 10,
        persistEventCursor: false,
      })
      const dc = pcs[0].channels[0]
      dc.open()
      expect(rtc.getCarrier()).toBe("datachannel")
      dc.push({ kind: "event", event: "claude://message", seq: 11, payload: null })
      const before = relayed(sig).length
      dc.readyState = "closed"
      dc[handler]?.()
      expect(rtc.getCarrier()).toBe("relay")
      expect(relayed(sig).slice(before)).toContainEqual({ kind: "event-resume", since: 11 })
    }
  )

  describe("R08: chunked requests", () => {
    it.each([8, 9, 32])("never overrun the Host's reassembler with %d at once", async (count) => {
      const { rtc, dc } = await openDirect()
      const host = new RtcChunkReassembler()
      const answered: string[] = []
      const send = dc.send.bind(dc)
      dc.send = (raw) => {
        send(raw)
        // Full after every frame: each chunk is a chance for another to cut in.
        dc.bufferedAmount = 2 * 1024 * 1024
        setTimeout(() => dc.drain(), 0)
        const result = host.accept(raw)
        if (result.kind === "cancel") throw new Error(`refused: ${result.reason}`)
        if (result.kind !== "message" || !result.messageId) return
        const { id } = JSON.parse(host.decode(result)) as { id: string }
        answered.push(id)
        dc.push({ id, ok: true, result: id })
      }
      const large = Array.from({ length: count }, () => rtc.call("write", LARGE))
      await expect(Promise.all(large)).resolves.toHaveLength(count)
      expect(new Set(answered).size).toBe(count)
    })

    it("lets a small request pass a chunked one that is still going out", async () => {
      const { rtc, sig } = await openRelay()
      const writes: Array<() => void> = []
      const sent: string[] = []
      sig.send = (async (_kind: string, body: unknown) => {
        sent.push((body as { text: string }).text)
        await new Promise<void>((resolve) => writes.push(resolve))
      }) as typeof sig.send
      const large = rtc.call("write", LARGE).catch((error: unknown) => error)
      const second = rtc.call("write", LARGE).catch((error: unknown) => error)
      const small = rtc.call("ping").catch((error: unknown) => error)
      expect(frames(sent).map((frame) => frame.kind ?? frame.method)).toEqual([
        "chunk/start",
        "ping",
      ])
      rtc.close()
      await Promise.all([large, second, small])
    })

    it("ends the request the Host refused, without echoing the refusal", async () => {
      const { rtc, dc } = await openDirect()
      const refused = rtc.call("write", LARGE)
      const kept = rtc.call("write", LARGE)
      await tick()
      const starts = frames(dc.sent).filter((frame) => frame.kind === "chunk/start")
      dc.push({
        kind: "chunk/cancel",
        messageId: starts[0].messageId,
        reason: "reassembly_overflow",
      })
      await expect(refused).rejects.toThrow("before running it (reassembly_overflow)")
      await expect(refused).rejects.toBeInstanceOf(RtcCarrierError)
      expect(frames(dc.sent).some((frame) => frame.kind === "chunk/cancel")).toBe(false)
      dc.push({ kind: "chunk/cancel", messageId: "unknown", reason: "invalid_chunk" })
      rtc.close()
      await expect(kept).rejects.toThrow("closing")
    })
  })

  describe("R09: a changed peer-to-peer setting", () => {
    it("starts and ends peer to peer on the running session", async () => {
      const { rtc, sig, pcs } = await openRelay()
      expect(pcs).toHaveLength(0)
      rtc.setP2p(true)
      await tick()
      expect(pcs).toHaveLength(1)
      pcs[0].channels[0].open()
      expect(rtc.getCarrier()).toBe("datachannel")
      rtc.setP2p(false)
      expect(rtc.getState()).toBe("open")
      expect(rtc.getCarrier()).toBe("relay")
      expect(pcs[0].connectionState).toBe("closed")
      expect(rtc.nudgeP2pUpgrade()).toBe(false)
      expect(sig.closed).toBe(false)
    })

    it("falls back to the relay deadline when it ends the only attempt", async () => {
      const { rtc, pcs } = makeRtc({ relayHandshakeTimeoutMs: 10 })
      const connected = rtc.connect()
      await tick()
      rtc.setP2p(false)
      await expect(connected).rejects.toThrow("P2P is off")
      expect(pcs[0].connectionState).toBe("closed")
    })

    it("reconnects without a peer when only the data channel was carrying it", async () => {
      const { rtc, pcs } = await openDirect({ reconnectBackoffMs: [1] })
      rtc.setP2p(false)
      expect(rtc.getState()).toBe("reconnecting")
      expect(pcs[0].connectionState).toBe("closed")
      await waitFor(() => rtc.getState() !== "reconnecting")
      expect(pcs).toHaveLength(1)
    })
  })

  async function waitFor(condition: () => boolean) {
    const deadline = Date.now() + 2_000
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("condition not met in time")
      await tick(2)
    }
  }
})
