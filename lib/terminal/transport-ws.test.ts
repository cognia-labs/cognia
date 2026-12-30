/** @jest-environment jsdom */

/* eslint-disable no-var -- hoisted jest.mock factories run when transitive imports call pickTransport() at module load */
var mockIsCapacitor = true
var mockHasWebCompanionTarget = false
var mockCompanionStorageLoad = jest.fn(async () => COMPANION_ENDPOINT_FROM_STORAGE)
/* eslint-enable no-var */

jest.mock("@/lib/tauri", () => ({
  isTauri: () => false,
  isCapacitor: () => mockIsCapacitor,
}))

jest.mock("@/lib/platform/web-companion", () => ({
  hasWebCompanionTarget: () => mockHasWebCompanionTarget,
}))

jest.mock("@/lib/tauri/companion-storage", () => ({
  pickCompanionStorage: () => ({ load: mockCompanionStorageLoad }),
}))

import { setActiveRemoteEndpoint, setActiveRemoteTransport } from "@/lib/tauri/transport-routing"

import {
  decodeTerminalFrame,
  decodeTerminalJson,
  encodeTerminalFrame,
  makeTerminalFrame,
  TerminalFrameKind,
} from "./protocol"
import {
  __resetEndpointResolverForTesting,
  __setSocketTicketIssuerForTesting,
  __setTerminalDataChannelResolverForTesting,
  __setWebSocketFactoryForTesting,
  configureCompanionEndpointResolver,
  pickRemoteSpawn,
  RemoteTerminalSession,
} from "./transport-ws"
import { __resetHostCapabilitiesForTests, getHostCapabilities } from "./host-capabilities"

const COMPANION_ENDPOINT = {
  baseUrl: "https://desktop.local:27890",
  deviceId: "device-1",
  devicePrivateKeyJwk: { kty: "EC", crv: "P-256", d: "device-key" },
  deviceKeyThumbprint: "thumbprint",
  serverVersion: "1.0.0",
}

/** What the shell-agnostic companion target book hands back. */
const COMPANION_ENDPOINT_FROM_STORAGE = {
  ...COMPANION_ENDPOINT,
  baseUrl: "https://cognia.example:27890",
  deviceId: "browser-device-1",
}

const SESSION_ID = "11111111-1111-4111-8111-111111111111"

interface MockSocket {
  url: string
  readyState: number
  binaryType: string
  sent: Uint8Array[]
  send: jest.Mock
  close: jest.Mock
  addEventListener: jest.Mock
  removeEventListener: jest.Mock
  fireOpen(): void
  fireFrame(kind: TerminalFrameKind, payload?: unknown, sequence?: bigint): void
  fireBytes(
    kind: TerminalFrameKind,
    payload: Uint8Array,
    sequence?: bigint,
    sessionId?: string
  ): void
  fireClose(): void
  fireError(): void
}

const sockets: MockSocket[] = []
let ticketCounter = 0

class MockTerminalDataChannel extends EventTarget {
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

  fireFrame(kind: TerminalFrameKind, payload: unknown, sequence: bigint): void {
    const bytes = encodeTerminalFrame(
      makeTerminalFrame(kind, {
        sessionId: SESSION_ID,
        sequence,
        payload: new TextEncoder().encode(JSON.stringify(payload)),
      })
    )
    this.dispatchEvent(new MessageEvent("message", { data: bytes.slice().buffer }))
  }

  close(): void {
    this.readyState = "closed"
    this.dispatchEvent(new Event("close"))
  }
}

function latestSocket(): MockSocket {
  const socket = sockets.at(-1)
  if (!socket) throw new Error("no WebSocket created")
  return socket
}

function sessionInfo() {
  return {
    id: SESSION_ID,
    hostId: "host-a",
    kind: "localPty" as const,
    profileId: "profile-a",
    projectId: "project-a",
    extensionId: null,
    origin: "remote" as const,
    shell: "/bin/zsh",
    createdAt: 1,
    lastActivityAt: 2,
    currentController: "companion:device-a",
    attachedClients: 1,
    alive: true,
    sandboxed: true,
    integrationCapabilities: {
      osc633: true,
      commandStatus: true,
      cwdTracking: true,
      degradedReason: null,
    },
    replay: { firstSequence: 0, lastSequence: 0, retainedBytes: 0, truncated: false },
  }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

async function completeSpawn(
  request: Parameters<typeof RemoteTerminalSession.spawn>[0] = {
    profileId: "profile-a",
    shell: "/bin/zsh",
    rows: 24,
    cols: 80,
  }
): Promise<RemoteTerminalSession> {
  const promise = RemoteTerminalSession.spawn(request)
  await flush()
  const socket = latestSocket()
  socket.fireOpen()
  await flush()
  const spawn = decodeTerminalFrame(socket.sent.at(-1)!)
  socket.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), spawn.sequence)
  return promise
}

beforeAll(() => {
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = class {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSED = 3
    url: string
    readyState = 0
    binaryType = "blob"
    sent: Uint8Array[] = []
    private listeners = new Map<string, Set<(event: Event | MessageEvent) => void>>()

    constructor(url: string) {
      this.url = url
      sockets.push(this as unknown as MockSocket)
    }

    send = jest.fn((value: Uint8Array) => this.sent.push(new Uint8Array(value)))
    close = jest.fn(() => {
      this.readyState = 3
    })
    addEventListener = jest.fn(
      (
        name: string,
        listener: (event: Event | MessageEvent) => void,
        options?: AddEventListenerOptions
      ) => {
        const wrapped = options?.once
          ? (event: Event | MessageEvent) => {
              this.listeners.get(name)?.delete(wrapped)
              listener(event)
            }
          : listener
        const listeners = this.listeners.get(name) ?? new Set()
        listeners.add(wrapped)
        this.listeners.set(name, listeners)
      }
    )
    removeEventListener = jest.fn((name: string, listener: (event: Event) => void) => {
      this.listeners.get(name)?.delete(listener)
    })
    private fire(name: string, event: Event | MessageEvent): void {
      for (const listener of [...(this.listeners.get(name) ?? [])]) listener(event)
    }
    fireOpen(): void {
      this.readyState = 1
      this.fire("open", new Event("open"))
    }
    fireFrame(kind: TerminalFrameKind, payload: unknown = {}, sequence = BigInt(0)): void {
      const bytes = new TextEncoder().encode(JSON.stringify(payload))
      this.fireBytes(kind, bytes, sequence)
    }
    fireBytes(
      kind: TerminalFrameKind,
      payload: Uint8Array,
      sequence = BigInt(0),
      sessionId = SESSION_ID
    ): void {
      const encoded = encodeTerminalFrame(makeTerminalFrame(kind, { sessionId, sequence, payload }))
      this.fire("message", new MessageEvent("message", { data: encoded.slice().buffer }))
    }
    fireClose(): void {
      this.readyState = 3
      this.fire("close", new Event("close"))
    }
    fireError(): void {
      this.fire("error", new Event("error"))
    }
  }
})

beforeEach(() => {
  setActiveRemoteTransport(null)
  setActiveRemoteEndpoint(null)
  sockets.splice(0)
  ticketCounter = 0
  __resetHostCapabilitiesForTests()
  mockIsCapacitor = true
  mockHasWebCompanionTarget = false
  mockCompanionStorageLoad.mockClear()
  configureCompanionEndpointResolver(async () => ({
    ...COMPANION_ENDPOINT,
  }))
  __setSocketTicketIssuerForTesting(async () => ({
    ticket: `ticket-${++ticketCounter}`,
    expiresAt: Date.now() + 60_000,
  }))
  __setWebSocketFactoryForTesting()
  __setTerminalDataChannelResolverForTesting()
})

afterEach(() => {
  jest.useRealTimers()
  __resetEndpointResolverForTesting()
})

describe("RemoteTerminalSession canonical LAN transport", () => {
  it("keeps the captured endpoint attribution when the active host changes during spawn", async () => {
    configureCompanionEndpointResolver(async () => ({
      ...COMPANION_ENDPOINT,
      remoteHost: { id: "registry-a", label: "Build host" },
    }))
    const pending = RemoteTerminalSession.spawn({ shell: "/bin/zsh", rows: 24, cols: 80 })
    await flush()
    configureCompanionEndpointResolver(async () => ({
      ...COMPANION_ENDPOINT,
      baseUrl: "https://other.local",
      remoteHost: { id: "registry-b", label: "Other host" },
    }))
    latestSocket().fireOpen()
    await flush()
    const request = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    latestSocket().fireFrame(
      TerminalFrameKind.SessionSnapshot,
      { ...sessionInfo(), hostId: "durable-a" },
      request.sequence
    )
    expect((await pending).info).toMatchObject({
      hostId: "durable-a",
      remoteHost: { id: "registry-a", label: "Build host" },
    })
  })

  it("lists and reattaches existing host-owned sessions", async () => {
    const listPromise = RemoteTerminalSession.listLan()
    await flush()
    latestSocket().fireOpen()
    await flush()
    const list = decodeTerminalFrame(latestSocket().sent[0])
    expect(list.kind).toBe(TerminalFrameKind.List)
    latestSocket().fireFrame(
      TerminalFrameKind.HostSnapshot,
      { hostId: "host-a", sessions: [sessionInfo()] },
      list.sequence
    )
    await expect(listPromise).resolves.toEqual([
      { ...sessionInfo(), remoteHost: { id: null, label: COMPANION_ENDPOINT.baseUrl } },
    ])

    const attachPromise = RemoteTerminalSession.reattachLan(SESSION_ID, 9)
    await flush()
    latestSocket().fireOpen()
    await flush()
    const attach = decodeTerminalFrame(latestSocket().sent[0])
    expect(attach.kind).toBe(TerminalFrameKind.Attach)
    expect(decodeTerminalJson(attach)).toEqual({ resumeAfter: 9 })
    latestSocket().fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), attach.sequence)
    await expect(attachPromise).resolves.toMatchObject({
      info: { id: SESSION_ID, remoteHost: { id: null, label: COMPANION_ENDPOINT.baseUrl } },
    })
  })

  it("uses a single-use ticket URL and sends only a synchronized profile identifier", async () => {
    const promise = RemoteTerminalSession.spawn({
      profileId: "profile-a",
      shell: "/bin/zsh",
      cwd: "/secret/project",
      env: { SECRET: "must-not-cross-the-wire" },
      rows: 24,
      cols: 80,
    })
    await flush()
    const socket = latestSocket()
    expect(socket.url).toContain("/ws/terminal?ticket=ticket-1")
    expect(socket.url).not.toContain("device-jwt")
    expect(socket.url).not.toContain("shell")
    socket.fireOpen()
    await flush()
    const frame = decodeTerminalFrame(socket.sent[0]!)
    expect(frame.kind).toBe(TerminalFrameKind.Spawn)
    expect(decodeTerminalJson(frame)).toEqual({ profileId: "profile-a" })
    socket.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), frame.sequence)
    await expect(promise).resolves.toMatchObject({ id: SESSION_ID })
  })

  it("surfaces typed spawn errors", async () => {
    const promise = RemoteTerminalSession.spawn({ shell: "ignored", rows: 24, cols: 80 })
    await flush()
    latestSocket().fireOpen()
    await flush()
    const request = decodeTerminalFrame(latestSocket().sent[0]!)
    latestSocket().fireFrame(
      TerminalFrameKind.Error,
      { code: "resource_limit", message: "host session limit" },
      request.sequence
    )
    await expect(promise).rejects.toMatchObject({ code: "resource_limit" })
  })

  it("dispatches output, integration, replay gaps, controller changes, and exit", async () => {
    const session = await completeSpawn()
    const output: number[][] = []
    const integrations: unknown[] = []
    const gaps: unknown[] = []
    const controls: unknown[] = []
    let exit: number | null | undefined
    session.onData((bytes) => output.push([...bytes]))
    session.onIntegration((event) => integrations.push(event))
    session.onReplayGap((gap) => gaps.push(gap))
    session.onControlState((state) => controls.push(state))
    session.onExit((code) => {
      exit = code
    })
    latestSocket().fireBytes(TerminalFrameKind.Stdout, new Uint8Array([72, 105]), BigInt(4))
    latestSocket().fireFrame(TerminalFrameKind.Integration, { kind: "prompt_start" }, BigInt(5))
    latestSocket().fireFrame(TerminalFrameKind.ReplayGap, {
      requestedAfter: 1,
      firstAvailable: 3,
      lastAvailable: 5,
    })
    latestSocket().fireFrame(TerminalFrameKind.ControllerChanged, {
      controller: "another-device",
    })
    latestSocket().fireFrame(TerminalFrameKind.Exit, { code: 7 }, BigInt(6))
    await flush()
    expect(session.processExitConfirmed).toBe(true)
    expect(output).toEqual([[72, 105]])
    expect(integrations).toEqual([{ kind: "prompt_start" }])
    expect(gaps).toEqual([{ requestedAfter: 1, firstAvailable: 3, lastAvailable: 5 }])
    expect(controls).toContainEqual({
      role: "viewer",
      controllerId: "another-device",
      reason: "takeover",
    })
    expect(exit).toBe(7)
  })

  it("applies unsolicited (sequence 0) session snapshots as roster refreshes (ADR-0133)", async () => {
    const session = await completeSpawn()
    const before = session.info
    const infos: number[] = []
    session.onInfo((info) => infos.push(info.participants?.length ?? -1))

    latestSocket().fireFrame(
      TerminalFrameKind.SessionSnapshot,
      {
        ...sessionInfo(),
        currentController: "desktop",
        attachedClients: 2,
        participants: [
          { clientId: "desktop", deviceId: null, local: true, role: "controller" },
          { clientId: "companion:device-a", deviceId: "device-a", local: false, role: "viewer" },
        ],
      },
      BigInt(0)
    )
    await flush()

    expect(session.info).toBe(before)
    expect(session.info.currentController).toBe("desktop")
    expect(session.participants).toHaveLength(2)
    expect(infos).toEqual([2])
  })

  it("encodes stdin, resize, control, detach, and kill as binary commands", async () => {
    const session = await completeSpawn()
    await session.write("ls\n")
    const stdin = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    expect(stdin.kind).toBe(TerminalFrameKind.Stdin)
    expect([...stdin.payload]).toEqual([108, 115, 10])

    const resize = session.resize(32, 120)
    await flush()
    let request = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    expect(request.kind).toBe(TerminalFrameKind.Resize)
    latestSocket().fireFrame(TerminalFrameKind.Ack, { ok: true }, request.sequence)
    await resize

    const take = session.takeControl()
    await flush()
    request = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    expect(request.kind).toBe(TerminalFrameKind.TakeControl)
    latestSocket().fireFrame(TerminalFrameKind.Ack, { ok: true }, request.sequence)
    await take

    const detach = session.detach()
    await flush()
    request = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    expect(request.kind).toBe(TerminalFrameKind.Detach)
    latestSocket().fireFrame(TerminalFrameKind.Ack, { ok: true }, request.sequence)
    await detach
    expect(session.isExited).toBe(false)
  })

  it("releases the lease and kills through the host, logging non-replay host errors", async () => {
    const session = await completeSpawn()
    const controls: unknown[] = []
    session.onControlState((state) => controls.push(state))
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})

    // A host-side error that is not a replay gap is surfaced (not swallowed);
    // a replay-gap error is handled by the ReplayGap frame path instead.
    latestSocket().fireFrame(TerminalFrameKind.Error, { code: "replay_gap", message: "gap" })
    latestSocket().fireFrame(TerminalFrameKind.Error, {
      code: "permission_denied",
      message: "nope",
    })
    await flush()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain("permission_denied")

    const release = session.releaseControl()
    await flush()
    let request = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    expect(request.kind).toBe(TerminalFrameKind.ReleaseControl)
    latestSocket().fireFrame(TerminalFrameKind.Ack, { ok: true }, request.sequence)
    await release
    expect(controls).toContainEqual({ role: "viewer", controllerId: null, reason: "released" })

    const kill = session.kill()
    await flush()
    request = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    expect(request.kind).toBe(TerminalFrameKind.Kill)
    latestSocket().fireFrame(TerminalFrameKind.Ack, { ok: true }, request.sequence)
    await kill
    expect(session.isExited).toBe(true)
    expect(session.processExitConfirmed).toBe(false)
    // Killing an exited session is a no-op.
    await session.kill()
    warn.mockRestore()
  })

  it("reattaches with replay sequence and flushes bounded pending input", async () => {
    jest.useFakeTimers()
    const session = await completeSpawn()
    latestSocket().fireBytes(TerminalFrameKind.Stdout, new Uint8Array([1]), BigInt(9))
    latestSocket().fireClose()
    await session.write("queued\n")
    jest.advanceTimersByTime(1_000)
    await flush()
    expect(ticketCounter).toBe(2)
    const reconnect = latestSocket()
    expect(reconnect.url).toContain("ticket=ticket-2")
    reconnect.fireOpen()
    await flush()
    const attach = decodeTerminalFrame(reconnect.sent[0]!)
    expect(attach.kind).toBe(TerminalFrameKind.Attach)
    expect(decodeTerminalJson(attach)).toEqual({ resumeAfter: 9 })
    reconnect.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), attach.sequence)
    for (let index = 0; index < 5 && reconnect.sent.length < 2; index += 1) {
      await flush()
    }
    expect(reconnect.sent).toHaveLength(2)
    const queued = decodeTerminalFrame(reconnect.sent[1]!)
    expect(queued.kind).toBe(TerminalFrameKind.Stdin)
    expect(new TextDecoder().decode(queued.payload)).toBe("queued\n")
  })

  it("rejects missing pairing and expired tickets before opening a socket", async () => {
    configureCompanionEndpointResolver(async () => null)
    await expect(
      RemoteTerminalSession.spawn({ shell: "ignored", rows: 24, cols: 80 })
    ).rejects.toMatchObject({ code: "unpaired" })
    configureCompanionEndpointResolver(async () => ({
      ...COMPANION_ENDPOINT,
      baseUrl: "https://host",
    }))
    __setSocketTicketIssuerForTesting(async () => ({ ticket: "expired", expiresAt: 1 }))
    await expect(
      RemoteTerminalSession.spawn({ shell: "ignored", rows: 24, cols: 80 })
    ).rejects.toMatchObject({ code: "unauthorized" })
  })
})

describe("RemoteTerminalSession canonical WAN transport", () => {
  function activateWanHost(id: string, channel: () => MockTerminalDataChannel) {
    const hostTransport = {
      call: jest.fn(),
      subscribe: jest.fn(),
      getTerminalDataChannel: () => channel() as unknown as RTCDataChannel,
    }
    setActiveRemoteTransport(hostTransport)
    setActiveRemoteEndpoint({ ...COMPANION_ENDPOINT, remoteHost: { id, label: id } })
  }

  async function flushWan() {
    // The production resolver imports routing and the transport instance before
    // it captures their matching endpoint/channel binding.
    for (let index = 0; index < 12; index++) await flush()
  }

  it("attributes a WAN fallback and reconnects to its captured host after switching", async () => {
    jest.useFakeTimers()
    const original = new MockTerminalDataChannel()
    original.open()
    let hostAChannel = original
    activateWanHost("registry-a", () => hostAChannel)
    __setSocketTicketIssuerForTesting(async () => {
      throw new Error("LAN unavailable")
    })
    await expect(RemoteTerminalSession.spawn({ shell: "zsh", rows: 24, cols: 80 })).rejects.toThrow(
      "LAN unavailable"
    )
    const pending = RemoteTerminalSession.spawnWan({ shell: "zsh", rows: 24, cols: 80 })
    await flushWan()
    const other = new MockTerminalDataChannel()
    other.open()
    activateWanHost("registry-b", () => other)
    const spawn = decodeTerminalFrame(original.sent[0])
    original.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), spawn.sequence)
    const session = await pending
    expect(session.info.remoteHost).toEqual({ id: "registry-a", label: "registry-a" })

    hostAChannel = new MockTerminalDataChannel()
    hostAChannel.open()
    original.close()
    await jest.advanceTimersByTimeAsync(1000)
    await flushWan()
    const attach = decodeTerminalFrame(hostAChannel.sent[0])
    expect(attach.kind).toBe(TerminalFrameKind.Attach)
    expect(other.sent).toHaveLength(0)
    hostAChannel.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), attach.sequence)
    await flushWan()
    expect(session.info.remoteHost).toEqual({ id: "registry-a", label: "registry-a" })
  })

  it.each(["list", "reattach"] as const)(
    "captures WAN %s attribution before a host switch",
    async (operation) => {
      const channel = new MockTerminalDataChannel()
      channel.open()
      activateWanHost("registry-a", () => channel)
      const pending =
        operation === "list"
          ? RemoteTerminalSession.listWan()
          : RemoteTerminalSession.reattachWan(SESSION_ID)
      await flushWan()
      activateWanHost("registry-b", () => new MockTerminalDataChannel())
      const request = decodeTerminalFrame(channel.sent[0])
      channel.fireFrame(
        operation === "list" ? TerminalFrameKind.HostSnapshot : TerminalFrameKind.SessionSnapshot,
        operation === "list" ? { sessions: [sessionInfo()] } : sessionInfo(),
        request.sequence
      )
      const result = await pending
      const info = Array.isArray(result) ? result[0] : result.info
      expect(info.remoteHost).toEqual({ id: "registry-a", label: "registry-a" })
    }
  )

  it("spawns over the ordered cognia.terminal channel without a socket ticket", async () => {
    const channel = new MockTerminalDataChannel()
    __setTerminalDataChannelResolverForTesting(() => channel as unknown as RTCDataChannel)

    const promise = RemoteTerminalSession.spawnWan({
      profileId: "profile-a",
      shell: "/bin/zsh",
      rows: 24,
      cols: 80,
    })
    await flush()
    channel.open()
    await flush()

    const request = decodeTerminalFrame(channel.sent[0])
    expect(request.kind).toBe(TerminalFrameKind.Spawn)
    expect(sockets).toHaveLength(0)
    channel.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), request.sequence)

    await expect(promise).resolves.toMatchObject({ info: { id: SESSION_ID } })
  })

  it("shares one multiplexed channel and allocates unique request sequences", async () => {
    const channel = new MockTerminalDataChannel()
    __setTerminalDataChannelResolverForTesting(() => channel as unknown as RTCDataChannel)

    const first = RemoteTerminalSession.spawnWan({ shell: "ignored", rows: 24, cols: 80 })
    await flush()
    channel.open()
    await flush()
    const firstRequest = decodeTerminalFrame(channel.sent[0])
    channel.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), firstRequest.sequence)
    await first

    const second = RemoteTerminalSession.spawnWan({ shell: "ignored", rows: 24, cols: 80 })
    for (let index = 0; index < 5 && channel.sent.length < 2; index += 1) await flush()
    expect(channel.sent).toHaveLength(2)
    const secondRequest = decodeTerminalFrame(channel.sent[1])
    expect(secondRequest.sequence).toBeGreaterThan(firstRequest.sequence)
    channel.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), secondRequest.sequence)
    await second
  })
})

it("selects the remote session adapter on Capacitor", () => {
  expect(pickRemoteSpawn()).toBeTruthy()
})

describe("cloud companion endpoint resolution (ADR-0059 C1)", () => {
  beforeEach(() => {
    // Drop the per-test stub so the production default resolver runs.
    __resetEndpointResolverForTesting()
  })

  afterEach(() => {
    setActiveRemoteEndpoint(null)
  })

  it("selects the remote session adapter for a browser paired to a server", () => {
    mockIsCapacitor = false
    mockHasWebCompanionTarget = true
    expect(pickRemoteSpawn()).toBeTruthy()
  })

  it("has no remote adapter for a web standalone build", () => {
    mockIsCapacitor = false
    mockHasWebCompanionTarget = false
    expect(pickRemoteSpawn()).toBeNull()
  })

  it("resolves the endpoint from the companion target book in a paired browser", async () => {
    mockIsCapacitor = false
    mockHasWebCompanionTarget = true
    const promise = RemoteTerminalSession.spawn({ shell: "ignored", rows: 24, cols: 80 })
    // The default resolver `import()`s the storage module, so the socket lands
    // a few extra microtask ticks later than the stubbed-resolver tests.
    for (let index = 0; index < 10 && sockets.length === 0; index += 1) await flush()
    const socket = latestSocket()
    expect(socket.url).toContain("wss://cognia.example:27890/ws/terminal")
    expect(mockCompanionStorageLoad).toHaveBeenCalled()
    socket.fireOpen()
    await flush()
    const frame = decodeTerminalFrame(socket.sent[0]!)
    socket.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), frame.sequence)
    await expect(promise).resolves.toMatchObject({ id: SESSION_ID })
  })

  it("lets an active remote host outrank the local pairing", async () => {
    // ADR-0082 precedence: a desktop driving a remote Cognia must target that
    // host, never whatever pairing happens to sit in this shell's target book.
    mockIsCapacitor = true
    setActiveRemoteEndpoint({
      baseUrl: "https://remote-host.example:27890",
      deviceId: "remote-device",
      devicePrivateKeyJwk: { kty: "EC", crv: "P-256", d: "remote-key" },
      deviceKeyThumbprint: "remote-thumbprint",
      serverVersion: "1.0.0",
    })
    const promise = RemoteTerminalSession.spawn({ shell: "ignored", rows: 24, cols: 80 })
    for (let index = 0; index < 10 && sockets.length === 0; index += 1) await flush()
    const socket = latestSocket()
    expect(socket.url).toContain("wss://remote-host.example:27890/ws/terminal")
    expect(mockCompanionStorageLoad).not.toHaveBeenCalled()
    socket.fireOpen()
    await flush()
    const frame = decodeTerminalFrame(socket.sent[0]!)
    socket.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), frame.sequence)
    await expect(promise).resolves.toMatchObject({ id: SESSION_ID })
  })

  it("still reports unpaired for a web standalone build", async () => {
    mockIsCapacitor = false
    mockHasWebCompanionTarget = false
    await expect(
      RemoteTerminalSession.spawn({ shell: "ignored", rows: 24, cols: 80 })
    ).rejects.toMatchObject({ code: "unpaired" })
    expect(mockCompanionStorageLoad).not.toHaveBeenCalled()
  })
})

/**
 * The client used to guess the shell from `navigator.userAgent`, which over
 * ws/webrtc describes the wrong machine. The host says what it is instead, on
 * the two frames the client already receives before it can spawn.
 */
describe("learning what the host is", () => {
  const HOST = {
    platform: "linux",
    defaultShell: "/bin/ash",
    availableShells: [{ path: "/bin/ash", kind: "sh" }],
    homeDir: "/root",
  }

  it("records the description carried by a host snapshot", async () => {
    const listPromise = RemoteTerminalSession.listLan()
    await flush()
    latestSocket().fireOpen()
    await flush()
    const list = decodeTerminalFrame(latestSocket().sent[0])
    latestSocket().fireFrame(
      TerminalFrameKind.HostSnapshot,
      { hostId: "host-a", sessions: [], host: HOST },
      list.sequence
    )
    await listPromise
    expect(getHostCapabilities()).toEqual(HOST)
  })

  it("introduces itself with a bare hello and records the ack", async () => {
    const promise = RemoteTerminalSession.describeHost()
    await flush()
    await flush()
    latestSocket().fireOpen()
    await flush()
    await flush()
    const hello = decodeTerminalFrame(latestSocket().sent[0])
    expect(hello.kind).toBe(TerminalFrameKind.Hello)
    // Empty on purpose: the host refuses config / PATH / profile mutations
    // from a remote identity, so anything here would be a rejected frame.
    expect(hello.payload.length).toBe(0)
    latestSocket().fireFrame(
      TerminalFrameKind.Ack,
      { ok: true, hostId: "host-a", host: HOST },
      hello.sequence
    )
    await promise
    expect(getHostCapabilities()).toEqual(HOST)
  })

  // An older host predates the field. The client must keep its own fallback
  // rather than caching a half-answer it would then spawn against.
  it("leaves the host unknown when the snapshot does not describe one", async () => {
    const listPromise = RemoteTerminalSession.listLan()
    await flush()
    latestSocket().fireOpen()
    await flush()
    const list = decodeTerminalFrame(latestSocket().sent[0])
    latestSocket().fireFrame(
      TerminalFrameKind.HostSnapshot,
      { hostId: "host-a", sessions: [] },
      list.sequence
    )
    await listPromise
    expect(getHostCapabilities()).toBeNull()
  })

  it("does not throw when no transport can reach a host", async () => {
    configureCompanionEndpointResolver(async () => null)
    __setTerminalDataChannelResolverForTesting(async () => null)
    await expect(RemoteTerminalSession.describeHost()).resolves.toBeUndefined()
    expect(getHostCapabilities()).toBeNull()
  })

  it("sends requestId in Spawn frames and preserves logicalProfileId (T01, T15)", async () => {
    const pending = RemoteTerminalSession.spawn(
      { profileId: "__launch:build:123", shell: "/bin/zsh", rows: 24, cols: 80 },
      { requestId: "req-uuid-1", logicalProfileId: "build" }
    )
    await flush()
    latestSocket().fireOpen()
    await flush()
    const spawnFrame = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    expect(decodeTerminalJson(spawnFrame)).toEqual({
      profileId: "__launch:build:123",
      requestId: "req-uuid-1",
    })
    latestSocket().fireFrame(
      TerminalFrameKind.SessionSnapshot,
      { ...sessionInfo(), profileId: "__launch:build:123" },
      spawnFrame.sequence
    )
    const session = await pending
    expect(session.info.profileId).toBe("build")
  })

  it("keeps the attachment live when Kill is rejected by the host (T04)", async () => {
    const session = await completeSpawn()
    const exits: Array<number | null> = []
    session.onExit((code) => exits.push(code))

    const killPromise = session.kill()
    await flush()
    const killFrame = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    expect(killFrame.kind).toBe(TerminalFrameKind.Kill)
    latestSocket().fireFrame(
      TerminalFrameKind.Error,
      { code: "not_controller", message: "viewer cannot terminate session" },
      killFrame.sequence
    )

    await expect(killPromise).rejects.toThrow("viewer cannot terminate session")
    expect(session.isExited).toBe(false)
    expect(exits).toEqual([])
    expect(latestSocket().close).not.toHaveBeenCalled()
  })

  it("C11: sshForwardControl resolves on SshForwardSnapshot instead of timing out", async () => {
    const session = await completeSpawn()
    const pending = session.sshForwardControl({ kind: "status" })
    await flush()
    const req = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    expect(req.kind).toBe(TerminalFrameKind.SshForwardControl)
    latestSocket().fireFrame(
      TerminalFrameKind.SshForwardSnapshot,
      { forwards: [{ id: "lfwd-1", state: "active" }] },
      req.sequence
    )
    await expect(pending).resolves.toEqual([{ id: "lfwd-1", state: "active" }])
  })

  it("B04: multi-chunk writes use distinct sequences, offline >256 throws, and writeConfirmed awaits ACK", async () => {
    const session = await completeSpawn()
    const big = new Uint8Array(65_537).fill(65)
    await session.write(big)
    const sent = latestSocket()
      .sent.slice(-2)
      .map((buf) => decodeTerminalFrame(buf))
    expect(sent).toHaveLength(2)
    expect(sent[0]!.sequence).not.toBe(sent[1]!.sequence)

    const confirmed = session.writeConfirmed("ping\n")
    await flush()
    const frame = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    latestSocket().fireFrame(
      TerminalFrameKind.Error,
      { code: "not_controller", message: "read only" },
      frame.sequence
    )
    await expect(confirmed).rejects.toThrow("read only")

    latestSocket().fireClose()
    for (let i = 0; i < 256; i += 1) {
      await session.write("x")
    }
    await expect(session.write("overflow")).rejects.toThrow(/queue is full/i)
  })

  it("B05: setFlowControl sends FlowControl frame over the remote wire", async () => {
    const session = await completeSpawn()
    expect(session.supportsFlowControl).toBe(true)
    const pending = session.setFlowControl(true)
    await flush()
    const req = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    expect(req.kind).toBe(TerminalFrameKind.FlowControl)
    expect(decodeTerminalJson(req)).toEqual({ paused: true })
    latestSocket().fireFrame(TerminalFrameKind.Ack, { ok: true }, req.sequence)
    await expect(pending).resolves.toBe(true)
  })

  it("C10: failed detach keeps listeners live so a retry actually sends Detach", async () => {
    const session = await completeSpawn()
    const first = session.detach()
    await flush()
    const req1 = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    latestSocket().fireFrame(
      TerminalFrameKind.Error,
      { code: "host_offline", message: "transient" },
      req1.sequence
    )
    await expect(first).rejects.toThrow("transient")

    const retry = session.detach()
    await flush()
    const req2 = decodeTerminalFrame(latestSocket().sent.at(-1)!)
    expect(req2.kind).toBe(TerminalFrameKind.Detach)
    expect(req2.sequence).not.toBe(req1.sequence)
    latestSocket().fireFrame(TerminalFrameKind.Ack, { ok: true }, req2.sequence)
    await expect(retry).resolves.toBeUndefined()
  })

  it("B01 + C03: ignores other session sequences on shared connections and drops duplicate stream sequences", async () => {
    const session = await completeSpawn()
    const received: string[] = []
    session.onData((bytes) => received.push(new TextDecoder().decode(bytes)))
    // Frame from another session with sequence 40 must not advance this session's cursor.
    latestSocket().fireBytes(
      TerminalFrameKind.Stdout,
      new TextEncoder().encode("other"),
      BigInt(40),
      "00000000-0000-4000-8000-000000000099"
    )
    latestSocket().fireBytes(TerminalFrameKind.Stdout, new TextEncoder().encode("a1"), BigInt(2))
    // Duplicate/older sequence 2 & 1 must be dropped (C03).
    latestSocket().fireBytes(TerminalFrameKind.Stdout, new TextEncoder().encode("dup"), BigInt(2))
    latestSocket().fireBytes(TerminalFrameKind.Stdout, new TextEncoder().encode("old"), BigInt(1))
    latestSocket().fireBytes(TerminalFrameKind.Stdout, new TextEncoder().encode("a2"), BigInt(3))
    expect(received).toEqual(["a1", "a2"])
  })

  it("A17: unsolicited SessionSnapshot preserves remoteHost and logicalProfileId", async () => {
    const pending = RemoteTerminalSession.spawn(
      { shell: "/bin/zsh", rows: 24, cols: 80, profileId: "__launch:build:uuid" },
      { logicalProfileId: "build" }
    )
    for (let i = 0; i < 10 && sockets.length === 0; i += 1) await flush()
    const socket = latestSocket()
    socket.fireOpen()
    await flush()
    const spawnFrame = decodeTerminalFrame(socket.sent[0]!)
    socket.fireFrame(
      TerminalFrameKind.SessionSnapshot,
      { ...sessionInfo(), profileId: "__launch:build:uuid" },
      spawnFrame.sequence
    )
    const session = await pending
    const savedHost = session.info.remoteHost
    socket.fireFrame(
      TerminalFrameKind.SessionSnapshot,
      { ...sessionInfo(), profileId: "__launch:build:uuid", attachedClients: 2 },
      BigInt(0)
    )
    await flush()
    expect(session.info.profileId).toBe("build")
    expect(session.info.remoteHost).toEqual(savedHost)
  })

  it("A13: spawnWan retains active remote transport until session disposes and releases on failure", async () => {
    const closeTransport = jest.fn(async () => undefined)
    const channel = new MockTerminalDataChannel()
    channel.open()
    const fakeRemoteTransport = {
      call: jest.fn(),
      subscribe: jest.fn(() => () => undefined),
      dispose: closeTransport,
      getTerminalDataChannel: () => channel as unknown as RTCDataChannel,
      getTerminalClientId: () => "wan-client-1",
    }
    setActiveRemoteTransport(fakeRemoteTransport as never)
    setActiveRemoteEndpoint({
      ...COMPANION_ENDPOINT,
      remoteHost: { id: "h-wan", label: "WAN Host" },
    } as never)
    __setTerminalDataChannelResolverForTesting()
    try {
      const pending = RemoteTerminalSession.spawnWan({ shell: "/bin/zsh", rows: 24, cols: 80 })
      for (let i = 0; i < 10 && channel.sent.length === 0; i += 1) await flush()
      const spawnFrame = decodeTerminalFrame(channel.sent[0]!)
      channel.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), spawnFrame.sequence)
      const session = await pending

      // Switching away from the remote host while the WAN session is alive must NOT close it!
      setActiveRemoteTransport(null)
      expect(closeTransport).not.toHaveBeenCalled()

      // Detaching the session releases the retention lease and closes the superseded transport.
      const detachPromise = session.detach()
      await flush()
      const detachFrame = decodeTerminalFrame(channel.sent.at(-1)!)
      channel.fireFrame(TerminalFrameKind.Ack, {}, detachFrame.sequence)
      await detachPromise
      expect(closeTransport).toHaveBeenCalledTimes(1)

      // A13: listWan must release its retention lease in finally so switching hosts disposes the transport.
      const listDispose = jest.fn()
      const listChannel = new MockTerminalDataChannel()
      listChannel.open()
      setActiveRemoteTransport({
        call: jest.fn(),
        subscribe: jest.fn(() => () => undefined),
        dispose: listDispose,
        getTerminalDataChannel: () => listChannel as unknown as RTCDataChannel,
        getTerminalClientId: () => "wan-list-client",
      } as never)
      const listPromise = RemoteTerminalSession.listWan()
      for (let i = 0; i < 20 && listChannel.sent.length === 0; i += 1) await flush()
      const listFrame = decodeTerminalFrame(listChannel.sent[0]!)
      listChannel.fireFrame(TerminalFrameKind.HostSnapshot, { sessions: [] }, listFrame.sequence)
      await listPromise
      setActiveRemoteTransport(null)
      expect(listDispose).toHaveBeenCalledTimes(1)

      // A13: spawnWan failure releases its retention lease immediately.
      const failDispose = jest.fn()
      const failChannel = new MockTerminalDataChannel()
      failChannel.open()
      setActiveRemoteTransport({
        call: jest.fn(),
        subscribe: jest.fn(() => () => undefined),
        dispose: failDispose,
        getTerminalDataChannel: () => failChannel as unknown as RTCDataChannel,
        getTerminalClientId: () => "wan-fail-client",
      } as never)
      const failSpawn = RemoteTerminalSession.spawnWan({ shell: "/bin/zsh", rows: 24, cols: 80 })
      for (let i = 0; i < 20 && failChannel.sent.length === 0; i += 1) await flush()
      const failFrame = decodeTerminalFrame(failChannel.sent[0]!)
      failChannel.fireFrame(
        TerminalFrameKind.Error,
        { code: "permission_denied", message: "denied" },
        failFrame.sequence
      )
      await expect(failSpawn).rejects.toThrow("denied")
      setActiveRemoteTransport(null)
      expect(failDispose).toHaveBeenCalledTimes(1)
    } finally {
      setActiveRemoteTransport(null)
      setActiveRemoteEndpoint(null)
    }
  })

  it("A14: detach during an in-flight reconnect aborts reconnect without sending Attach or queued writes", async () => {
    jest.useFakeTimers()
    try {
      const pending = RemoteTerminalSession.spawn({ shell: "/bin/zsh", rows: 24, cols: 80 })
      for (let i = 0; i < 10 && sockets.length === 0; i += 1) await flush()
      const sock1 = latestSocket()
      sock1.fireOpen()
      await flush()
      const spawnFrame = decodeTerminalFrame(sock1.sent[0]!)
      sock1.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), spawnFrame.sequence)
      const session = await pending

      // Drop connection -> queues reconnect + offline write.
      sock1.fireClose()
      await session.write("queued-while-down")
      // Start reconnect (opens sock2) and call detach() BEFORE sock2 opens.
      jest.advanceTimersByTime(1_000)
      for (let i = 0; i < 10 && sockets.length < 2; i += 1) await flush()
      const sock2 = latestSocket()
      await session.detach()
      sock2.fireOpen()
      await flush()

      // sock2 must NEVER send Attach or Stdin after detach!
      const kinds = sock2.sent.map((buf) => decodeTerminalFrame(buf).kind)
      expect(kinds).not.toContain(TerminalFrameKind.Attach)
      expect(kinds).not.toContain(TerminalFrameKind.Stdin)
    } finally {
      jest.useRealTimers()
    }
  })

  it("B01: two WAN sessions sharing one channel keep independent resumeAfter cursors on reconnect", async () => {
    jest.useFakeTimers()
    const channel1 = new MockTerminalDataChannel()
    channel1.open()
    let activeChannel = channel1
    setActiveRemoteTransport({
      call: jest.fn(),
      subscribe: jest.fn(() => () => undefined),
      dispose: jest.fn(),
      getTerminalDataChannel: () => activeChannel as unknown as RTCDataChannel,
      getTerminalClientId: () => "wan-shared-client",
    } as never)
    setActiveRemoteEndpoint({
      ...COMPANION_ENDPOINT,
      remoteHost: { id: "h-shared", label: "Shared WAN" },
    } as never)
    __setTerminalDataChannelResolverForTesting()

    const idA = "11111111-1111-4111-8111-11111111111a"
    const idB = "22222222-2222-4222-8222-22222222222b"
    const fireChannelFrame = (
      ch: MockTerminalDataChannel,
      kind: TerminalFrameKind,
      sessionId: string,
      payload: Uint8Array,
      sequence: bigint
    ) => {
      const bytes = encodeTerminalFrame(makeTerminalFrame(kind, { sessionId, sequence, payload }))
      ch.dispatchEvent(new MessageEvent("message", { data: bytes.slice().buffer }))
    }

    try {
      const pA = RemoteTerminalSession.spawnWan({ shell: "/bin/zsh", rows: 24, cols: 80 })
      for (let i = 0; i < 20 && channel1.sent.length < 1; i += 1) await flush()
      const fA = decodeTerminalFrame(channel1.sent[0]!)
      fireChannelFrame(
        channel1,
        TerminalFrameKind.SessionSnapshot,
        idA,
        new TextEncoder().encode(JSON.stringify({ ...sessionInfo(), id: idA })),
        fA.sequence
      )
      const sessionA = await pA

      const pB = RemoteTerminalSession.spawnWan({ shell: "/bin/zsh", rows: 24, cols: 80 })
      for (let i = 0; i < 20 && channel1.sent.length < 2; i += 1) await flush()
      const fB = decodeTerminalFrame(channel1.sent[1]!)
      fireChannelFrame(
        channel1,
        TerminalFrameKind.SessionSnapshot,
        idB,
        new TextEncoder().encode(JSON.stringify({ ...sessionInfo(), id: idB })),
        fB.sequence
      )
      const sessionB = await pB

      // Session A receives up to seq 3, Session B receives up to seq 40 on the SAME channel.
      fireChannelFrame(
        channel1,
        TerminalFrameKind.Stdout,
        idA,
        new TextEncoder().encode("A3"),
        BigInt(3)
      )
      fireChannelFrame(
        channel1,
        TerminalFrameKind.Stdout,
        idB,
        new TextEncoder().encode("B40"),
        BigInt(40)
      )
      await flush()

      // Drop channel1 and supply a fresh channel2 on reconnect.
      const channel2 = new MockTerminalDataChannel()
      activeChannel = channel2
      channel1.close()
      jest.advanceTimersByTime(1_000)
      await flush()
      channel2.open()
      await flush()

      const attaches = channel2.sent
        .map((buf) => decodeTerminalFrame(buf))
        .filter((f) => f.kind === TerminalFrameKind.Attach)
      const attachA = attaches.find((f) => f.sessionId === idA)
      const attachB = attaches.find((f) => f.sessionId === idB)
      expect(attachA).toBeDefined()
      expect(attachB).toBeDefined()
      expect(decodeTerminalJson<{ resumeAfter: number }>(attachA!)).toEqual({ resumeAfter: 3 })
      expect(decodeTerminalJson<{ resumeAfter: number }>(attachB!)).toEqual({ resumeAfter: 40 })
      void sessionA
      void sessionB
    } finally {
      setActiveRemoteTransport(null)
      setActiveRemoteEndpoint(null)
      jest.useRealTimers()
    }
  })

  it("C05: writeConfirmed awaits in-flight flushPendingWrites before sending its own frame", async () => {
    jest.useFakeTimers()
    try {
      const pending = RemoteTerminalSession.spawn({ shell: "/bin/zsh", rows: 24, cols: 80 })
      for (let i = 0; i < 10 && sockets.length === 0; i += 1) await flush()
      const sock1 = latestSocket()
      sock1.fireOpen()
      await flush()
      const spawnFrame = decodeTerminalFrame(sock1.sent[0]!)
      sock1.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), spawnFrame.sequence)
      const session = await pending

      // Disconnect and queue an offline write.
      sock1.fireClose()
      await session.write("queued-first")

      // Reconnect sock2, intercept send so flush stays in flight across microtasks.
      jest.advanceTimersByTime(1_000)
      for (let i = 0; i < 10 && sockets.length < 2; i += 1) await flush()
      const sock2 = latestSocket()
      const originalSend = sock2.send
      let releaseFlushSend!: () => void
      let firstStdinPaused = false
      const sentPayloads: string[] = []
      sock2.send = jest.fn((buf: Uint8Array) => {
        const frame = decodeTerminalFrame(buf)
        if (frame.kind === TerminalFrameKind.Stdin) {
          sentPayloads.push(new TextDecoder().decode(frame.payload))
        }
        return originalSend(buf)
      })

      sock2.fireOpen()
      await flush()
      const attachFrame = decodeTerminalFrame(sock2.sent[0]!)
      // Hold back the flush step by overriding sendStdinBytes indirectly:
      // replace sock2.fireFrame delivery so Attach resolves and starts flushPendingWrites.
      const origSendStdin = (
        session as unknown as {
          sendStdinBytes: (bytes: Uint8Array, awaitAck: boolean) => Promise<void>
        }
      ).sendStdinBytes.bind(session)
      ;(
        session as unknown as {
          sendStdinBytes: (bytes: Uint8Array, awaitAck: boolean) => Promise<void>
        }
      ).sendStdinBytes = async (bytes, awaitAck) => {
        if (!firstStdinPaused && !awaitAck) {
          firstStdinPaused = true
          await new Promise<void>((r) => {
            releaseFlushSend = r
          })
        }
        return origSendStdin(bytes, awaitAck)
      }

      sock2.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), attachFrame.sequence)
      for (let i = 0; i < 10 && !firstStdinPaused; i += 1) await flush()
      expect(firstStdinPaused).toBe(true)

      // Call writeConfirmed while flushPendingWrites is paused mid-flight!
      const controller = new AbortController()
      const cancelled = session
        .writeConfirmed("cancelled", controller.signal)
        .catch((error) => error)
      const confirmedPromise = session.writeConfirmed("confirmed-second")
      await flush()
      controller.abort()
      // Must NOT have leapfrogged ahead of queued-first!
      expect(sentPayloads).toEqual([])

      // Release flush -> queued-first sends, then confirmed-second sends strictly AFTER it.
      releaseFlushSend()
      await flush()
      await flush()
      const lastFrame = decodeTerminalFrame(sock2.sent.at(-1)!)
      sock2.fireFrame(TerminalFrameKind.Ack, {}, lastFrame.sequence)
      await confirmedPromise
      expect(sentPayloads).toEqual(["queued-first", "confirmed-second"])
      await expect(cancelled).resolves.toMatchObject({ name: "AbortError" })
    } finally {
      jest.useRealTimers()
    }
  })

  it("A14: detach during Attach RTT stops reconnect without emitting connected or rescheduling", async () => {
    jest.useFakeTimers()
    try {
      const pending = RemoteTerminalSession.spawn({ shell: "/bin/zsh", rows: 24, cols: 80 })
      for (let i = 0; i < 10 && sockets.length === 0; i += 1) await flush()
      const sock1 = latestSocket()
      sock1.fireOpen()
      await flush()
      const spawnFrame = decodeTerminalFrame(sock1.sent[0]!)
      sock1.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), spawnFrame.sequence)
      const session = await pending
      const states: string[] = []
      session.onTransportState((s) => states.push(s))

      sock1.fireClose()
      jest.advanceTimersByTime(1_000)
      for (let i = 0; i < 10 && sockets.length < 2; i += 1) await flush()
      const sock2 = latestSocket()
      sock2.fireOpen()
      await flush()
      // Attach is now in flight on sock2 (connection is open, reconnectStartedAt !== null).
      const attachFrame = decodeTerminalFrame(sock2.sent[0]!)
      expect(attachFrame.kind).toBe(TerminalFrameKind.Attach)

      // Detach mid-Attach RTT must succeed cleanly without racing or rescheduling!
      await session.detach()
      sock2.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), attachFrame.sequence)
      await flush()
      expect(states).not.toContain("connected")
      // Advancing timers must not open a third socket.
      jest.advanceTimersByTime(10_000)
      await flush()
      expect(sockets).toHaveLength(2)
    } finally {
      jest.useRealTimers()
    }
  })

  it("C10: socket closing mid-Detach rejects and resumes reconnect instead of getting stuck closed", async () => {
    jest.useFakeTimers()
    try {
      const pending = RemoteTerminalSession.spawn({ shell: "/bin/zsh", rows: 24, cols: 80 })
      for (let i = 0; i < 10 && sockets.length === 0; i += 1) await flush()
      const sock1 = latestSocket()
      sock1.fireOpen()
      await flush()
      const spawnFrame = decodeTerminalFrame(sock1.sent[0]!)
      sock1.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), spawnFrame.sequence)
      const session = await pending

      const detachPromise = session.detach()
      await flush()
      // Connection drops while Detach is in flight!
      sock1.fireClose()
      await expect(detachPromise).rejects.toThrow()

      // Must schedule reconnect (not short-circuited by `this.detaching === true`)!
      jest.advanceTimersByTime(1_000)
      for (let i = 0; i < 10 && sockets.length < 2; i += 1) await flush()
      expect(sockets).toHaveLength(2)
    } finally {
      jest.useRealTimers()
    }
  })

  it("A14: WAN detach during Attach RTT keeps listener so compensating Detach runs and releases transport", async () => {
    jest.useFakeTimers()
    const disposeTransport = jest.fn()
    const ch1 = new MockTerminalDataChannel()
    ch1.open()
    let activeCh = ch1
    setActiveRemoteTransport({
      call: jest.fn(),
      subscribe: jest.fn(() => () => undefined),
      dispose: disposeTransport,
      getTerminalDataChannel: () => activeCh as unknown as RTCDataChannel,
      getTerminalClientId: () => "wan-a14",
    } as never)
    setActiveRemoteEndpoint({
      ...COMPANION_ENDPOINT,
      remoteHost: { id: "h-a14", label: "WAN A14" },
    } as never)
    __setTerminalDataChannelResolverForTesting()
    try {
      const p = RemoteTerminalSession.spawnWan({ shell: "/bin/zsh", rows: 24, cols: 80 })
      for (let i = 0; i < 20 && ch1.sent.length === 0; i += 1) await flush()
      const fSpawn = decodeTerminalFrame(ch1.sent[0]!)
      ch1.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), fSpawn.sequence)
      const session = await p

      // Switch host away (retained until session disposes), drop ch1, open ch2 -> Attach is in flight.
      setActiveRemoteTransport(null)
      const ch2 = new MockTerminalDataChannel()
      activeCh = ch2
      ch1.close()
      jest.advanceTimersByTime(1_000)
      await flush()
      ch2.open()
      for (let i = 0; i < 10 && ch2.sent.length === 0; i += 1) await flush()
      const attachFrame = decodeTerminalFrame(ch2.sent[0]!)
      expect(attachFrame.kind).toBe(TerminalFrameKind.Attach)

      // Detach mid-Attach RTT on shared WAN!
      await session.detach()
      // Server finishes Attach -> compensating Detach MUST be sent on ch2!
      ch2.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), attachFrame.sequence)
      for (let i = 0; i < 10 && ch2.sent.length < 2; i += 1) await flush()
      const compDetach = decodeTerminalFrame(ch2.sent[1]!)
      expect(compDetach.kind).toBe(TerminalFrameKind.Detach)
      ch2.fireFrame(TerminalFrameKind.Ack, {}, compDetach.sequence)
      await flush()
      await flush()
      expect(disposeTransport).toHaveBeenCalledTimes(1)
    } finally {
      setActiveRemoteTransport(null)
      setActiveRemoteEndpoint(null)
      jest.useRealTimers()
    }
  })

  it("C05: write queues behind pendingWrites and writeConfirmed rejects during reconnect Attach RTT", async () => {
    jest.useFakeTimers()
    try {
      const pending = RemoteTerminalSession.spawn({ shell: "/bin/zsh", rows: 24, cols: 80 })
      for (let i = 0; i < 10 && sockets.length === 0; i += 1) await flush()
      const sock1 = latestSocket()
      sock1.fireOpen()
      await flush()
      const spawnFrame = decodeTerminalFrame(sock1.sent[0]!)
      sock1.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), spawnFrame.sequence)
      const session = await pending

      sock1.fireClose()
      await session.write("offline-1")
      jest.advanceTimersByTime(1_000)
      for (let i = 0; i < 10 && sockets.length < 2; i += 1) await flush()
      const sock2 = latestSocket()
      sock2.fireOpen()
      await flush()
      const attachFrame = decodeTerminalFrame(sock2.sent[0]!)
      expect(attachFrame.kind).toBe(TerminalFrameKind.Attach)

      // During Attach RTT: write() MUST enqueue behind offline-1 (not send early / leapfrog!),
      // and writeConfirmed() MUST reject with host_offline!
      await session.write("during-attach-2")
      await expect(session.writeConfirmed("confirmed-early")).rejects.toThrow(/not open/)
      const stdinBeforeAttach = sock2.sent
        .map((buf) => decodeTerminalFrame(buf))
        .filter((f) => f.kind === TerminalFrameKind.Stdin)
      expect(stdinBeforeAttach).toHaveLength(0)

      // Once Attach succeeds, queued writes flush in strict FIFO order.
      sock2.fireFrame(TerminalFrameKind.SessionSnapshot, sessionInfo(), attachFrame.sequence)
      await flush()
      await flush()
      const stdinAfterAttach = sock2.sent
        .map((buf) => decodeTerminalFrame(buf))
        .filter((f) => f.kind === TerminalFrameKind.Stdin)
        .map((f) => new TextDecoder().decode(f.payload))
      expect(stdinAfterAttach).toEqual(["offline-1", "during-attach-2"])
    } finally {
      jest.useRealTimers()
    }
  })
})
