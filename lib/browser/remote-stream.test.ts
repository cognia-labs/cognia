import {
  RemoteBrowserStream,
  decodeRemoteBrowserFrame,
  decodeRemoteBrowserFrameBytes,
  remoteBrowserWebSocketUrl,
  canvasPointToFrame,
} from "./remote-stream"

function frameBytes(payload = new Uint8Array([0xff, 0xd8, 0xff])): ArrayBuffer {
  const bytes = new Uint8Array(24 + payload.length)
  const view = new DataView(bytes.buffer)
  view.setUint8(0, 1)
  view.setUint8(1, 1)
  view.setUint16(2, 24)
  view.setUint32(4, 42)
  view.setUint16(8, 1280)
  view.setUint16(10, 720)
  view.setBigUint64(12, BigInt(123456))
  view.setUint32(20, payload.length)
  bytes.set(payload, 24)
  return bytes.buffer
}

class FakeSocket {
  binaryType = ""
  sent: string[] = []
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null
  send(value: string) {
    this.sent.push(value)
  }
  close() {
    this.onclose?.()
  }
}

it("decodes the fixed versioned JPEG frame header", () => {
  expect(decodeRemoteBrowserFrame(frameBytes())).toMatchObject({
    version: 1,
    codec: "jpeg",
    sequence: 42,
    width: 1280,
    height: 720,
    timestamp: 123456,
  })
})

it("rejects malformed or unsupported media frames", () => {
  expect(() => decodeRemoteBrowserFrame(new ArrayBuffer(3))).toThrow(/truncated/)
  const unsupported = frameBytes()
  new DataView(unsupported).setUint8(0, 2)
  expect(() => decodeRemoteBrowserFrame(unsupported)).toThrow(/version/)
})

it("builds a ticket-only browser stream URL", () => {
  const url = remoteBrowserWebSocketUrl("https://cloud.example.com/", "session/a", "one shot")
  expect(url).toBe("wss://cloud.example.com/ws/browser/session%2Fa?ticket=one+shot")
  expect(url).not.toContain("jwt")
})

it("acks frames and sends human input only with the current lease epoch", async () => {
  const socket = new FakeSocket()
  const onFrame = jest.fn()
  const onLease = jest.fn()
  const onEvent = jest.fn()
  const stream = new RemoteBrowserStream({
    sessionId: "browser-1",
    serverBaseUrl: "https://cloud.example.com",
    issueTicket: async () => ({ ticket: "once", expiresAt: Date.now() + 60_000 }),
    createSocket: () => socket as unknown as WebSocket,
    onFrame,
    onLease,
    onEvent,
  })

  await stream.connect()
  socket.onopen?.()
  socket.onmessage?.({ data: frameBytes() })
  expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ sequence: 42 }))
  expect(JSON.parse(socket.sent[0])).toMatchObject({
    version: 1,
    type: "frame.ack",
    payload: { sequence: 42 },
  })

  stream.takeover()
  expect(JSON.parse(socket.sent[1])).toMatchObject({ version: 1, type: "control.takeover" })
  socket.onmessage?.({
    data: JSON.stringify({
      version: 1,
      type: "result",
      payload: { lease: { epoch: 9, controller: { kind: "human", id: "device-1" } } },
    }),
  })
  expect(onLease).toHaveBeenCalledWith(expect.objectContaining({ epoch: 9 }))
  expect(stream.sendInput({ kind: "mouse", payload: { type: "mouseMoved", x: 10, y: 20 } })).toBe(
    true
  )
  expect(JSON.parse(socket.sent[2])).toMatchObject({
    type: "input",
    payload: { epoch: 9 },
  })
  socket.onmessage?.({
    data: JSON.stringify({
      version: 1,
      type: "event",
      payload: { kind: "pages.changed", activePageId: "page-2" },
    }),
  })
  expect(onEvent).toHaveBeenCalledWith({ kind: "pages.changed", activePageId: "page-2" })
})

it("does not send input before human takeover", async () => {
  const socket = new FakeSocket()
  const stream = new RemoteBrowserStream({
    sessionId: "browser-1",
    serverBaseUrl: "https://cloud.example.com",
    issueTicket: async () => ({ ticket: "once", expiresAt: Date.now() + 60_000 }),
    createSocket: () => socket as unknown as WebSocket,
  })
  await stream.connect()
  expect(stream.sendInput({ kind: "key", payload: { type: "keyDown", key: "x" } })).toBe(false)
  expect(socket.sent).toEqual([])
})

it("decodes sub-views zero-copy, hydrates initial lease on connected, and skips closed sockets", async () => {
  const raw = new Uint8Array(frameBytes())
  const padded = new Uint8Array(raw.length + 8)
  padded.set(raw, 4)
  const view = padded.subarray(4, 4 + raw.length)
  const decoded = decodeRemoteBrowserFrameBytes(view)
  expect(decoded.sequence).toBe(42)
  expect(decoded.jpeg.buffer).toBe(padded.buffer)
  expect(decoded.jpeg.byteOffset).toBe(28)

  const socket = Object.assign(new FakeSocket(), { readyState: 0 })
  const onLease = jest.fn()
  const stream = new RemoteBrowserStream({
    sessionId: "browser-1",
    serverBaseUrl: "https://cloud.example.com",
    issueTicket: async () => ({ ticket: "once", expiresAt: Date.now() + 60_000 }),
    createSocket: () => socket as unknown as WebSocket,
    onLease,
  })
  await stream.connect()
  // Socket is still CONNECTING (readyState=0): takeover must not throw or send.
  stream.takeover()
  expect(socket.sent).toEqual([])
  socket.readyState = 1
  socket.onmessage?.({
    data: JSON.stringify({
      version: 1,
      type: "connected",
      payload: {
        sessionId: "browser-1",
        lease: { epoch: 5, controller: { kind: "human", id: "device-1" } },
      },
    }),
  })
  expect(onLease).toHaveBeenCalledWith(expect.objectContaining({ epoch: 5 }))
})

it("decodes webp and h264 codec tags and reports multi-device viewerCount updates", async () => {
  const webpBuf = frameBytes(new Uint8Array([1, 2, 3, 4]))
  new DataView(webpBuf).setUint8(1, 2)
  expect(decodeRemoteBrowserFrame(webpBuf)).toMatchObject({ codec: "webp", sequence: 42 })

  const h264Buf = frameBytes(new Uint8Array([0, 0, 0, 1]))
  new DataView(h264Buf).setUint8(1, 3)
  expect(decodeRemoteBrowserFrame(h264Buf)).toMatchObject({ codec: "h264", sequence: 42 })

  const badCodec = frameBytes()
  new DataView(badCodec).setUint8(1, 99)
  expect(() => decodeRemoteBrowserFrame(badCodec)).toThrow(/codec/)

  const socket = new FakeSocket()
  const onViewers = jest.fn()
  const stream = new RemoteBrowserStream({
    sessionId: "browser-1",
    serverBaseUrl: "https://cloud.example.com",
    issueTicket: async () => ({ ticket: "once", expiresAt: Date.now() + 60_000 }),
    createSocket: () => socket as unknown as WebSocket,
    onViewers,
  })
  await stream.connect()
  socket.onmessage?.({
    data: JSON.stringify({
      version: 1,
      type: "connected",
      payload: { sessionId: "browser-1", lease: null, viewerCount: 2, isOwnerDevice: false },
    }),
  })
  socket.onmessage?.({
    data: JSON.stringify({
      version: 1,
      type: "event",
      payload: { kind: "viewers.changed", viewerCount: 3 },
    }),
  })
  expect(onViewers.mock.calls).toEqual([[2], [3]])
})

describe("canvasPointToFrame", () => {
  const frame = { width: 1280, height: 720 }

  it("maps straight through when the element matches the frame's aspect", () => {
    const box = { left: 0, top: 0, width: 640, height: 360 }
    expect(canvasPointToFrame({ x: 320, y: 180 }, box, frame)).toEqual({ x: 640, y: 360 })
  })

  // A tall chat rail letterboxes a landscape frame top and bottom. The picture
  // occupies 300×168.75 in the middle of a 300×600 element.
  it("accounts for the letterbox bars of a tall element", () => {
    const box = { left: 0, top: 0, width: 300, height: 600 }
    const top = (600 - 168.75) / 2
    expect(canvasPointToFrame({ x: 150, y: top + 84.375 }, box, frame)).toEqual({
      x: 640,
      y: 360,
    })
    expect(canvasPointToFrame({ x: 0, y: top }, box, frame)).toEqual({ x: 0, y: 0 })
  })

  it("accounts for pillarbox bars of a wide element", () => {
    const box = { left: 100, top: 50, width: 1000, height: 360 }
    // Drawn 640×360, centred: 180px bars either side.
    expect(canvasPointToFrame({ x: 100 + 180 + 320, y: 50 + 180 }, box, frame)).toEqual({
      x: 640,
      y: 360,
    })
  })

  it("clamps a point in the bars to the nearest edge", () => {
    const box = { left: 0, top: 0, width: 300, height: 600 }
    expect(canvasPointToFrame({ x: -20, y: 5 }, box, frame)).toEqual({ x: 0, y: 0 })
    expect(canvasPointToFrame({ x: 320, y: 595 }, box, frame)).toEqual({ x: 1280, y: 720 })
  })

  it("answers the origin rather than NaN before anything has been measured", () => {
    expect(
      canvasPointToFrame({ x: 5, y: 5 }, { left: 0, top: 0, width: 0, height: 0 }, frame)
    ).toEqual({ x: 0, y: 0 })
  })
})

describe("RemoteBrowserStream lifecycle fencing", () => {
  it("does not open a zombie socket when close() runs while issueTicket() is in flight", async () => {
    let resolveTicket!: (value: { ticket: string; expiresAt: number }) => void
    const createSocket = jest.fn(() => new FakeSocket() as unknown as WebSocket)
    const onState = jest.fn()
    const stream = new RemoteBrowserStream({
      sessionId: "browser-1",
      serverBaseUrl: "https://cloud.example.com",
      issueTicket: () =>
        new Promise((resolve) => {
          resolveTicket = resolve
        }),
      createSocket,
      onState,
    })

    const connecting = stream.connect()
    stream.close()
    resolveTicket({ ticket: "late", expiresAt: Date.now() + 60_000 })
    await connecting

    expect(createSocket).not.toHaveBeenCalled()
    expect(onState).toEqual(expect.any(Function))
    expect(onState.mock.calls).toEqual([["connecting"]])
  })

  it("closes an existing socket before opening a replacement on reconnect", async () => {
    const sockets: Array<FakeSocket & { closed: boolean }> = []
    const stream = new RemoteBrowserStream({
      sessionId: "browser-1",
      serverBaseUrl: "https://cloud.example.com",
      issueTicket: async () => ({ ticket: "once", expiresAt: Date.now() + 60_000 }),
      createSocket: () => {
        const s = Object.assign(new FakeSocket(), { closed: false })
        const origClose = s.close.bind(s)
        s.close = () => {
          s.closed = true
          origClose()
        }
        sockets.push(s)
        return s as unknown as WebSocket
      },
    })

    await stream.connect()
    await stream.connect()

    expect(sockets).toHaveLength(2)
    expect(sockets[0].closed).toBe(true)
    expect(sockets[1].closed).toBe(false)
  })

  it("ignores late onopen/onerror/onmessage callbacks from a closed socket", async () => {
    const socket = new FakeSocket()
    const onState = jest.fn()
    const onLease = jest.fn()
    const onFrame = jest.fn()
    const stream = new RemoteBrowserStream({
      sessionId: "browser-1",
      serverBaseUrl: "https://cloud.example.com",
      issueTicket: async () => ({ ticket: "once", expiresAt: Date.now() + 60_000 }),
      createSocket: () => socket as unknown as WebSocket,
      onState,
      onLease,
      onFrame,
    })

    await stream.connect()
    socket.onopen?.()
    stream.close()

    socket.onopen?.()
    socket.onerror?.()
    socket.onmessage?.({ data: frameBytes() })
    socket.onmessage?.({
      data: JSON.stringify({
        version: 1,
        type: "result",
        payload: { lease: { epoch: 7, controller: { kind: "human", id: "d1" } } },
      }),
    })

    expect(onState.mock.calls).toEqual([["connecting"], ["connected"]])
    expect(onLease).not.toHaveBeenCalled()
    expect(onFrame).not.toHaveBeenCalled()
  })

  it("clears the human control lease and rejects sendInput() when the socket disconnects", async () => {
    const socket = Object.assign(new FakeSocket(), { readyState: 1 })
    const onLease = jest.fn()
    const onState = jest.fn()
    const stream = new RemoteBrowserStream({
      sessionId: "browser-1",
      serverBaseUrl: "https://cloud.example.com",
      issueTicket: async () => ({ ticket: "once", expiresAt: Date.now() + 60_000 }),
      createSocket: () => socket as unknown as WebSocket,
      onLease,
      onState,
    })

    await stream.connect()
    socket.onopen?.()
    socket.onmessage?.({
      data: JSON.stringify({
        version: 1,
        type: "result",
        payload: { lease: { epoch: 9, controller: { kind: "human", id: "device-1" } } },
      }),
    })
    expect(stream.sendInput({ kind: "key", payload: { type: "keyDown", key: "a" } })).toBe(true)

    socket.readyState = 3
    socket.onclose?.()

    expect(onLease).toHaveBeenLastCalledWith(null)
    expect(onState).toHaveBeenLastCalledWith("offline")
    expect(stream.sendInput({ kind: "key", payload: { type: "keyDown", key: "b" } })).toBe(false)
    expect(socket.sent).toHaveLength(1)
  })
})
