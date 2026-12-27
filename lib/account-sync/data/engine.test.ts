import "fake-indexeddb/auto"

import { revokeDevice } from "../enrollment/manage"
import { TEST_SPACE, testServer } from "../enrollment/test-support"
import type { FakeSyncServer } from "../testing/fake-sync-server"
import { __clearAccountSyncKeyCache } from "../vault-store"
import {
  REVOKED_CLOSE_CODE,
  accountSyncLockName,
  startAccountSyncEngine,
  type AccountSyncEngine,
  type AccountSyncEngineDeps,
  type EngineStatus,
  type LockManagerLike,
  type OpenSocket,
} from "./engine"
import { disarm, replaceWithAccount } from "./join"
import { closeAll, settleAll, syncedDevices, type SyncDevice } from "./test-support"
import type { AccountSyncCaptureState } from "./types"

beforeEach(() => __clearAccountSyncKeyCache())

const session = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, title: "Plan", createdAt: 1, updatedAt: 1, ...extra }) as never

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (await check()) return
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** A live socket of the sync service: it opens at once and answers every ping. */
class FakeSocket {
  readonly sent: string[] = []
  closed = false
  /** Set false for a peer that went away without a word. */
  answering = true
  constructor(
    readonly url: string,
    private readonly options: Parameters<OpenSocket>[1]
  ) {}
  async send(data: string | Uint8Array) {
    if (this.closed) throw new Error("the socket is closed")
    this.sent.push(String(data))
    if (data === "ping" && this.answering) this.options.onMessage?.("pong")
  }
  /** The engine's end. */
  async close() {
    this.closed = true
  }
  /** The peer's end. */
  drop(code = 1006) {
    if (this.closed) return
    this.closed = true
    this.options.onClose?.({ code, reason: null })
  }
  receive(message: unknown) {
    if (!this.closed) this.options.onMessage?.(JSON.stringify(message))
  }
}

/** Sockets the engines open, told about every push the fake server stores. */
function socketHub(server: FakeSyncServer) {
  const sockets: FakeSocket[] = []
  let running = true
  void (async () => {
    while (running) {
      await server.nextPush()
      await Promise.resolve()
      for (const socket of sockets)
        socket.receive({ type: "ops", lastSeq: server.batches.at(-1)?.lastSeq })
    }
  })()
  return {
    sockets,
    open: (async (url, options) => {
      const socket = new FakeSocket(url, options)
      sockets.push(socket)
      return socket
    }) satisfies OpenSocket,
    live: () => sockets.filter((socket) => !socket.closed),
    dispose: () => {
      running = false
    },
  }
}

/** Exclusive Web Locks, in request order. */
function fakeLocks(): LockManagerLike {
  const tails = new Map<string, Promise<void>>()
  return {
    request(name, { signal }, callback) {
      const before = tails.get(name) ?? Promise.resolve()
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      tails.set(
        name,
        before.then(() => held)
      )
      return before.then(async () => {
        if (signal.aborted) {
          release()
          throw new DOMException("aborted", "AbortError")
        }
        try {
          await callback()
        } finally {
          release()
        }
      })
    },
  }
}

const FAST = {
  pushDebounceMs: 5,
  pushMaxDelayMs: 40,
  pingMs: 20,
  openMs: 1_000,
  longPollWaitS: 1,
  retryMs: () => 20,
}

async function engineFor(
  device: SyncDevice,
  overrides: Partial<AccountSyncEngineDeps> = {}
): Promise<{ engine: AccountSyncEngine; statuses: EngineStatus[]; applied: string[][] }> {
  const statuses: EngineStatus[] = []
  const applied: string[][] = []
  const engine = startAccountSyncEngine({
    context: device.context,
    device: await device.keys(),
    db: device.db,
    locks: null,
    openSocket: null,
    delays: FAST,
    onStatus: (status) => statuses.push(status),
    onApplied: (tables) => applied.push([...tables]),
    ...overrides,
  })
  return { engine, statuses, applied }
}

const running = (engine: AccountSyncEngine) => engine.status().kind === "running"

/** Delays long enough that nothing happens unless the test asks for a round. */
const SLOW = {
  pushDebounceMs: 60_000,
  pushMaxDelayMs: 60_000,
  pingMs: 60_000,
  openMs: 60_000,
  longPollWaitS: 1,
  retryMs: () => 60_000,
}

function syncState(engine: AccountSyncEngine) {
  const status = engine.status()
  return status.kind === "running" ? status : undefined
}

const themeOf = async (device: SyncDevice) => (await device.db.settings.get("singleton"))?.theme

/** A socket that opens when told to and never announces anything. */
function quietSocket() {
  const opening = Promise.withResolvers<void>()
  let asked = false
  return {
    open: () => opening.resolve(),
    asked: () => asked,
    openSocket: (async (url, options) => {
      asked = true
      await opening.promise
      return new FakeSocket(url, options)
    }) satisfies OpenSocket,
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

describe("startAccountSyncEngine", () => {
  it("carries a write to the other device over the live socket", async () => {
    const { server, devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const hub = socketHub(server)
    const first = await engineFor(a, { openSocket: hub.open })
    const second = await engineFor(b, { openSocket: hub.open })
    await until(() => hub.live().length === 2)
    await until(() => {
      const status = second.engine.status()
      return status.kind === "running" && status.live === "socket"
    })

    await a.db.sessions.put(session("s1"))
    await until(async () => (await b.db.sessions.get("s1")) !== undefined)
    expect(second.applied.flat()).toContain("sessions")
    await until(() => {
      const status = first.engine.status()
      return status.kind === "running" && status.pending === 0 && status.lastSyncedAt !== null
    })
    // The socket is kept alive.
    await until(() => hub.live()[0]!.sent.includes("ping"))

    first.engine.stop()
    second.engine.stop()
    expect(hub.live()).toHaveLength(0)
    expect(first.engine.status()).toEqual({ kind: "stopped" })
    hub.dispose()
    closeAll(devices)
  })

  it("long-polls without a socket, and falls back to polling when the socket drops", async () => {
    const { server, devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const hub = socketHub(server)
    const first = await engineFor(a)
    const second = await engineFor(b, { openSocket: hub.open })
    await until(() => running(first.engine) && hub.live().length === 1)
    expect(first.engine.status()).toMatchObject({ live: "poll" })

    hub.live()[0]!.drop()
    await until(() => (second.engine.status() as { live?: string }).live === "poll")
    await b.db.sessions.put(session("from-b"))
    await until(async () => (await a.db.sessions.get("from-b")) !== undefined)
    await a.db.sessions.put(session("from-a"))
    await until(async () => (await b.db.sessions.get("from-a")) !== undefined)
    // And the socket comes back.
    await until(() => (second.engine.status() as { live?: string }).live === "socket")

    first.engine.stop()
    second.engine.stop()
    hub.dispose()
    closeAll(devices)
  })

  it("believes a removal only from the list, then disarms and stops", async () => {
    const { server, devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const hub = socketHub(server)
    const second = await engineFor(b, { openSocket: hub.open })
    await until(() => hub.live().length === 1)

    // A server claiming the removal is not enough: the engine reconnects.
    hub.live()[0]!.drop(REVOKED_CLOSE_CODE)
    await until(() => (second.engine.status() as { live?: string }).live === "poll")
    await until(() => (second.engine.status() as { live?: string }).live === "socket")
    expect(await b.db.accountSyncState.get("capture")).toBeDefined()
    expect(second.engine.status().kind).toBe("running")

    await revokeDevice(a.context, await a.keys(), (await b.keys()).deviceId)
    hub.live()[0]?.drop(REVOKED_CLOSE_CODE)
    await until(() => second.engine.status().kind === "removed")
    expect(await b.db.accountSyncState.get("capture")).toBeUndefined()
    expect(await b.context.vault.loadDeviceKeys()).toBeNull()
    expect(hub.live()).toHaveLength(0)
    hub.dispose()
    closeAll(devices)
  })

  it("lets one window per database lead, and the next take over when it stops", async () => {
    const { devices } = await syncedDevices(["a"])
    const a = devices[0] as SyncDevice
    const locks = fakeLocks()
    const first = await engineFor(a, { locks })
    const second = await engineFor(a, { locks })
    await until(() => running(first.engine))
    expect(second.engine.status()).toEqual({ kind: "follower" })
    expect(accountSyncLockName(a.db)).toBe(`cognia-account-sync:${a.db.name}`)

    first.engine.stop()
    await until(() => running(second.engine))
    second.engine.stop()
    closeAll(devices)
  })

  it("asks when both sides hold data, and joins as chosen after the backup", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await a.db.sessions.put(session("from-a"))
    await a.round()
    await disarm(b.db, { spaceId: TEST_SPACE })
    await b.db.sessions.put(session("from-b"))
    const backup = jest.fn(async () => undefined)
    const { engine, statuses } = await engineFor(b)
    await until(() => engine.status().kind === "join-choice")
    expect(engine.status()).toMatchObject({ local: { total: 1 }, remoteSeq: 1 })
    expect(backup).not.toHaveBeenCalled()

    // A cancelled backup changes nothing and leaves the choice open.
    await expect(
      engine.join("merge", async () => {
        throw new Error("cancelled")
      })
    ).rejects.toThrow("cancelled")
    expect(engine.status().kind).toBe("join-choice")
    expect(await b.db.accountSyncState.get("capture")).toBeUndefined()

    await engine.join("merge", backup)
    await until(() => running(engine))
    expect(backup).toHaveBeenCalledTimes(1)
    expect(statuses.some((status) => status.kind === "seeding")).toBe(true)
    await until(async () => (await b.db.sessions.get("from-a")) !== undefined)
    await until(
      async () => (await a.round()).applied > 0 || (await a.db.sessions.get("from-b")) !== undefined
    )
    expect(await a.db.sessions.get("from-b")).toBeDefined()
    await expect(engine.join("merge", backup)).rejects.toThrow("no join choice is pending")
    engine.stop()
    closeAll(devices)
  })

  it("seeds on its own when the account is still empty", async () => {
    const { server, devices } = await syncedDevices(["a"])
    const a = devices[0] as SyncDevice
    await disarm(a.db, { spaceId: TEST_SPACE })
    await a.db.sessions.bulkPut([session("s1"), session("s2")])
    const { engine } = await engineFor(a)
    await until(() => server.batches.length > 0)
    expect(server.batches.flatMap((batch) => batch.ops)).toHaveLength(2)
    engine.stop()
    closeAll(devices)
  })

  it("stops both directions for a class switched off, and catches up when it is on again", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const first = await engineFor(a)
    const second = await engineFor(b)
    await until(() => running(first.engine) && running(second.engine))

    await second.engine.setClasses({ content: false, settings: true })
    expect(second.engine.status()).toMatchObject({ classes: { content: false, settings: true } })
    await a.db.sessions.put(session("while-off"))
    await b.db.sessions.put(session("b-while-off"))
    await until(async () => (await a.db.accountSyncOutbox.count()) === 0)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(await b.db.sessions.get("while-off")).toBeUndefined()
    expect(await a.db.sessions.get("b-while-off")).toBeUndefined()

    await second.engine.setClasses({ content: true, settings: true })
    expect(
      ((await b.db.accountSyncState.get("capture")) as AccountSyncCaptureState).classes.content
    ).toBe(true)
    await until(async () => (await b.db.sessions.get("while-off")) !== undefined)
    await until(async () => (await a.db.sessions.get("b-while-off")) !== undefined)
    first.engine.stop()
    second.engine.stop()
    closeAll(devices)
  })

  it("sends nothing of a class switched off, not even through a key queued before", async () => {
    // The pusher read the row's current value for an entry queued before the
    // switch, so a theme saved after turning settings off went up at once.
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const { engine } = await engineFor(b, { delays: SLOW })
    await until(() => running(engine) && syncState(engine)?.lastSyncedAt != null)
    await b.db.settings.put({ id: "singleton", theme: "light" } as never)
    expect(await b.db.accountSyncOutbox.get(["settings", "theme"])).toBeDefined()
    await engine.setClasses({ content: true, settings: false })
    await b.db.settings.update("singleton", { theme: "dark" })
    const before = syncState(engine)!.lastSyncedAt!
    await tick()
    engine.syncNow()
    await until(() => (syncState(engine)?.lastSyncedAt ?? 0) > before)
    await a.round({ pullOnly: true })
    expect(await themeOf(a)).toBeUndefined()
    expect(syncState(engine)?.pending).toBe(1)

    await engine.setClasses({ content: true, settings: true })
    engine.syncNow()
    await until(async () => {
      await a.round({ pullOnly: true })
      return (await themeOf(a)) === "dark"
    })
    engine.stop()
    closeAll(devices)
  })

  it("keeps an edit made while a class was off and sends it once on again", async () => {
    // Capture stopped while off, so a key that already had a clock was skipped
    // by the re-seed: with no newer account op the two devices kept different
    // values for good.
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await a.db.settings.put({ id: "singleton", theme: "light" } as never)
    await settleAll(devices)
    const { engine } = await engineFor(b, { delays: SLOW })
    await until(() => running(engine))
    await engine.setClasses({ content: true, settings: false })
    await b.db.settings.update("singleton", { theme: "dark" })
    await engine.setClasses({ content: true, settings: true })
    engine.syncNow()
    await until(async () => {
      await a.round({ pullOnly: true })
      return (await themeOf(a)) === "dark"
    })
    expect(await themeOf(b)).toBe("dark")
    engine.stop()
    closeAll(devices)
  })

  it.each([
    ["this device's edit while off is newer", "local-newer"],
    ["the account's edit is newer", "remote-newer"],
  ] as const)("settles on the newer change after a class is on again: %s", async (_name, order) => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await a.db.settings.put({ id: "singleton", theme: "light" } as never)
    await settleAll(devices)
    const { engine } = await engineFor(b, { delays: SLOW })
    await until(() => running(engine))
    await engine.setClasses({ content: true, settings: false })
    const remoteEdit = async () => {
      await a.db.settings.update("singleton", { theme: "system" })
      await a.round({ pushOnly: true })
    }
    const localEdit = () => b.db.settings.update("singleton", { theme: "dark" })
    if (order === "local-newer") {
      await remoteEdit()
      await tick()
      await localEdit()
    } else {
      await localEdit()
      await tick()
      await remoteEdit()
    }
    const expected = order === "local-newer" ? "dark" : "system"
    await engine.setClasses({ content: true, settings: true })
    engine.syncNow()
    await until(async () => (await b.db.accountSyncOutbox.count()) === 0)
    await until(async () => {
      await a.round({ pullOnly: true })
      return (await themeOf(a)) === expected && (await themeOf(b)) === expected
    })
    engine.stop()
    closeAll(devices)
  })

  /** Holds the first answer of `method` until released, after the server handled the call. */
  function holdAnswer(device: SyncDevice, method: "pullOps" | "pushOps") {
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const real = device.context.api[method].bind(device.context.api) as (
      ...args: unknown[]
    ) => Promise<never>
    let calls = 0
    device.context.api[method] = (async (...args: unknown[]) => {
      calls += 1
      const answer = await real(...args)
      if (calls === 1) {
        started.resolve()
        await gate.promise
      }
      return answer
    }) as never
    return { started: started.promise, release: () => gate.resolve(), calls: () => calls }
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 150))
  const NEXT_DEVICE = "dev_00000000000000000000000000"
  /** Another person signs in on the same profile and takes their own account's data. */
  const rebind = (device: SyncDevice) =>
    replaceWithAccount({
      db: device.db,
      spaceId: "n".repeat(43),
      deviceId: NEXT_DEVICE,
      now: device.context.now,
    })

  it("drops a pull answer that arrives after it stopped and the database was re-bound (S11)", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await a.db.sessions.put(session("previous-owner"))
    await a.round()
    const pull = holdAnswer(b, "pullOps")
    const { engine, applied } = await engineFor(b)
    await pull.started
    engine.stop()
    await rebind(b)
    const bound = await b.db.accountSyncState.toArray()

    pull.release()
    await settled()
    expect(await b.db.sessions.toArray()).toEqual([])
    expect(await b.db.accountSyncState.toArray()).toEqual(bound)
    expect(applied).toEqual([])
    closeAll(devices)
  })

  it("neither settles nor sends the next binding's changes after a late push answer (S11)", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await b.db.sessions.put(session("previous-owner"))
    const push = holdAnswer(b, "pushOps")
    const { engine } = await engineFor(b)
    await push.started
    engine.stop()
    await rebind(b)
    await b.db.sessions.put(session("next-owner"))
    const cursor = await b.db.accountSyncState.get("cursor")
    const outbox = await b.db.accountSyncOutbox.toArray()
    expect(outbox).toHaveLength(1)

    push.release()
    await settled()
    expect(push.calls()).toBe(1)
    expect(await b.db.accountSyncState.get("cursor")).toEqual(cursor)
    expect(await b.db.accountSyncOutbox.toArray()).toEqual(outbox)
    await a.round()
    expect((await a.db.sessions.toArray()).map((row) => row.id)).toEqual(["previous-owner"])
    closeAll(devices)
  })

  it("leaves a binding made since armed when a removal answer arrives late (S11)", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const { engine } = await engineFor(b, { delays: SLOW })
    await until(() => running(engine))
    await revokeDevice(a.context, await a.keys(), (await b.keys()).deviceId)
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const forget = b.context.vault.forgetDevice.bind(b.context.vault)
    b.context.vault.forgetDevice = async (removal) => {
      started.resolve()
      await gate.promise
      return forget(removal)
    }
    engine.syncNow()
    await started.promise
    engine.stop()
    await rebind(b)

    gate.resolve()
    await settled()
    expect(await b.db.accountSyncState.get("capture")).toMatchObject({ deviceId: NEXT_DEVICE })
    closeAll(devices)
  })

  it("sends what waited for a class as soon as the class is on again", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const { engine } = await engineFor(b, { delays: { ...SLOW, pushDebounceMs: 60_000 } })
    await until(() => running(engine))
    await engine.setClasses({ content: false, settings: true })
    await b.db.sessions.put(session("waited"))
    await engine.setClasses({ content: true, settings: true })
    await until(async () => (await b.db.accountSyncOutbox.count()) === 0)
    await a.round()
    expect(await a.db.sessions.get("waited")).toBeDefined()
    engine.stop()
    closeAll(devices)
  })

  it("keeps a push failure standing through a successful pull", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const b = devices[1] as SyncDevice
    const socket = quietSocket()
    const { engine } = await engineFor(b, { delays: SLOW, openSocket: socket.openSocket })
    await until(socket.asked)
    socket.open()
    await until(() => syncState(engine)?.lastSyncedAt != null && syncState(engine)?.pending === 0)
    await b.db.settings.put({ id: "singleton", theme: "dark" } as never)
    const push = jest
      .spyOn(b.context.api, "pushOps")
      .mockRejectedValue(new Error("push unavailable"))
    const before = syncState(engine)!.lastSyncedAt!
    await tick()
    engine.syncNow()
    await until(() => syncState(engine)?.error === "push unavailable")
    // A pull on its own, after the push failed.
    const pulls = jest.spyOn(b.context.api, "pullOps")
    engine.syncNow()
    await until(() => pulls.mock.calls.length > 0)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(syncState(engine)).toMatchObject({ error: "push unavailable", pending: 1 })
    expect(syncState(engine)!.lastSyncedAt).toBe(before)

    push.mockRestore()
    engine.syncNow()
    await until(() => syncState(engine)?.error === null && syncState(engine)!.pending === 0)
    expect(syncState(engine)!.lastSyncedAt!).toBeGreaterThan(before)
    pulls.mockRestore()
    engine.stop()
    closeAll(devices)
  })

  describe("a retry that is no longer needed (A05)", () => {
    const RETRY_MS = 150
    const delays = { ...SLOW, retryMs: () => RETRY_MS }

    it("is not made once the push went up another way", async () => {
      const { server, devices } = await syncedDevices(["a"])
      const a = devices[0] as SyncDevice
      const socket = quietSocket()
      const { engine } = await engineFor(a, { delays, openSocket: socket.openSocket })
      socket.open()
      await until(() => syncState(engine)?.live === "socket")
      const push = jest.spyOn(a.context.api, "pushOps").mockRejectedValueOnce(new Error("offline"))
      await a.db.sessions.put(session("s1"))
      await until(() => syncState(engine)?.pending === 1)
      engine.syncNow()
      await until(() => syncState(engine)?.error === "offline")
      engine.syncNow()
      await until(() => syncState(engine)?.error === null && syncState(engine)?.pending === 0)
      await tick()
      const calls = server.calls.length
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS * 2))
      expect(server.calls.slice(calls)).toEqual([])
      expect(push).toHaveBeenCalledTimes(2)
      engine.stop()
      closeAll(devices)
    })

    it("is not made once a pull got through another way", async () => {
      const { server, devices } = await syncedDevices(["a"])
      const a = devices[0] as SyncDevice
      const socket = quietSocket()
      const { engine } = await engineFor(a, { delays, openSocket: socket.openSocket })
      socket.open()
      await until(() => syncState(engine)?.lastSyncedAt != null)
      jest.spyOn(a.context.api, "pullOps").mockRejectedValueOnce(new Error("offline"))
      engine.syncNow()
      await until(() => syncState(engine)?.error === "offline")
      engine.syncNow()
      await until(() => syncState(engine)?.error === null)
      await tick()
      const calls = server.calls.length
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS * 2))
      expect(server.calls.slice(calls)).toEqual([])
      engine.stop()
      closeAll(devices)
    })

    it("still comes when nothing else got through", async () => {
      const { devices } = await syncedDevices(["a"])
      const a = devices[0] as SyncDevice
      const socket = quietSocket()
      const { engine } = await engineFor(a, { delays, openSocket: socket.openSocket })
      socket.open()
      await until(() => syncState(engine)?.lastSyncedAt != null)
      jest.spyOn(a.context.api, "pullOps").mockRejectedValueOnce(new Error("offline"))
      engine.syncNow()
      await until(() => syncState(engine)?.error === "offline")
      await until(() => syncState(engine)?.error === null)
      engine.stop()
      closeAll(devices)
    })
  })

  describe("a long poll nobody needs to wait for (A06)", () => {
    const LONG = { ...SLOW, longPollWaitS: 20 }
    const waits = (server: FakeSyncServer) =>
      server.calls.filter((call) => call.startsWith("GET /ops")).length

    it("gives way to a sync asked for now, and waits again after it", async () => {
      const { server, devices } = await syncedDevices(["a"])
      const a = devices[0] as SyncDevice
      const { engine, statuses } = await engineFor(a, { delays: LONG })
      await until(() => syncState(engine)?.live === "poll" && waits(server) === 1)
      expect(syncState(engine)?.lastSyncedAt).toBeNull()

      const asked = Date.now()
      engine.syncNow()
      await until(() => syncState(engine)?.lastSyncedAt != null, 2_000)
      expect(Date.now() - asked).toBeLessThan(2_000)
      // The immediate pull, then the next wait, without an idle pause between.
      await until(() => waits(server) === 3, 1_000)
      expect(statuses.every((status) => status.kind !== "running" || status.error === null)).toBe(
        true
      )
      engine.stop()
      closeAll(devices)
    })

    it("gives way to the socket that replaces it", async () => {
      const { server, devices } = await syncedDevices(["a"])
      const a = devices[0] as SyncDevice
      const hub = socketHub(server)
      let refuse = true
      const { engine } = await engineFor(a, {
        delays: { ...LONG, retryMs: () => 30 },
        openSocket: async (url, options) => {
          if (refuse) throw new Error("not yet")
          return hub.open(url, options)
        },
      })
      await until(() => syncState(engine)?.live === "poll" && waits(server) === 1)
      refuse = false
      await until(() => syncState(engine)?.live === "socket")
      await until(() => syncState(engine)?.lastSyncedAt != null, 2_000)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(waits(server)).toBe(2)
      engine.stop()
      hub.dispose()
      closeAll(devices)
    })
  })

  it("clears a row from the too-large list once it went up", async () => {
    const { devices } = await syncedDevices(["a"])
    const a = devices[0] as SyncDevice
    const { engine } = await engineFor(a, { delays: SLOW })
    await until(() => running(engine))
    await a.db.sessions.put(session("big", { title: "x".repeat(600 * 1024) }))
    engine.syncNow()
    await until(() => syncState(engine)?.tooLarge.includes("sessions:big") === true)
    await a.db.sessions.update("big", { title: "short again" })
    engine.syncNow()
    await until(() => syncState(engine)?.tooLarge.length === 0 && syncState(engine)?.pending === 0)
    engine.stop()
    closeAll(devices)
  })

  it("announces a committed page's tables even when a later page fails", async () => {
    // The tables were handed on only after the whole pull; a later page's
    // error dropped the notice for the first page, which was already written
    // and past the cursor, so the open settings never heard of it.
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await a.db.settings.put({ id: "singleton", theme: "dark" } as never)
    await a.round({ pushOnly: true })
    const realPull = b.context.api.pullOps.bind(b.context.api)
    jest
      .spyOn(b.context.api, "pullOps")
      .mockImplementationOnce(async (...args) => ({ ...(await realPull(...args)), more: true }))
      .mockRejectedValueOnce(new Error("next page unavailable"))
    const { engine, applied } = await engineFor(b, {
      delays: SLOW,
      openSocket: quietSocket().openSocket,
    })
    await until(() => running(engine))
    engine.syncNow()
    await until(() => syncState(engine)?.error === "next page unavailable")
    expect(await themeOf(b)).toBe("dark")
    expect(applied).toContainEqual(["settings"])
    engine.stop()
    jest.restoreAllMocks()
    closeAll(devices)
  })

  it("passes a list change on, so the enrollment view looks again", async () => {
    const { server, devices } = await syncedDevices(["a"])
    const a = devices[0] as SyncDevice
    const hub = socketHub(server)
    const onRegistryChanged = jest.fn()
    const { engine } = await engineFor(a, { openSocket: hub.open, onRegistryChanged })
    await until(() => hub.live().length === 1 && running(engine))
    hub.live()[0]!.receive({ type: "registry", head: { seq: 9, hash: "h" } })
    await until(() => onRegistryChanged.mock.calls.length === 1)
    hub.live()[0]!.receive({ type: "enroll" })
    await until(() => onRegistryChanged.mock.calls.length === 2)
    engine.stop()
    hub.dispose()
    closeAll(devices)
  })

  it("backs off exponentially when joining fails repeatedly instead of pinning retryMs(1)", async () => {
    const { devices } = await syncedDevices(["a"])
    const a = devices[0] as SyncDevice
    await disarm(a.db, { spaceId: TEST_SPACE })
    await a.db.sessions.put(session("local-only"))
    const pullSpy = jest
      .spyOn(a.context.api, "pullOps")
      .mockRejectedValue(new Error("temporarily offline"))
    const retryCalls: number[] = []
    const { engine } = await engineFor(a, {
      delays: {
        ...FAST,
        retryMs: (failures) => {
          retryCalls.push(failures)
          return 10
        },
      },
    })
    await until(() => retryCalls.length >= 3)
    expect(retryCalls.slice(0, 3)).toEqual([1, 2, 3])
    engine.stop()
    pullSpy.mockRestore()
    closeAll(devices)
  })

  /** Requests the service took and never answers; each ends only with its signal. */
  function hangRequests(device: SyncDevice, path: RegExp) {
    const api = device.context.api as unknown as { fetchImpl: typeof fetch }
    const real = api.fetchImpl
    let hanging = 0
    api.fetchImpl = ((input: string, init: RequestInit) => {
      if (!path.test(input)) return real(input, init)
      hanging += 1
      return new Promise<Response>((_, reject) => {
        init.signal!.addEventListener("abort", () => {
          hanging -= 1
          reject(init.signal!.reason)
        })
      })
    }) as typeof fetch
    return { hanging: () => hanging, restore: () => (api.fetchImpl = real) }
  }

  it("hands the lead over when it stops while waiting to join again (S01)", async () => {
    const { devices } = await syncedDevices(["a"])
    const a = devices[0] as SyncDevice
    await disarm(a.db, { spaceId: TEST_SPACE })
    await a.db.sessions.put(session("local-only"))
    const offline = jest
      .spyOn(a.context.api, "pullOps")
      .mockRejectedValue(new Error("temporarily offline"))
    const locks = fakeLocks()
    const first = await engineFor(a, { locks, delays: SLOW })
    await until(() => syncState(first.engine)?.error === "temporarily offline")
    offline.mockRestore()
    const second = await engineFor(a, { locks })
    expect(second.engine.status().kind).toBe("follower")

    first.engine.stop()
    await until(() => second.engine.status().kind !== "follower")
    second.engine.stop()
    closeAll(devices)
  })

  it("hands the lead over when it stops while a request hangs (S05)", async () => {
    const { devices } = await syncedDevices(["a"])
    const a = devices[0] as SyncDevice
    const service = hangRequests(a, /./)
    const locks = fakeLocks()
    await disarm(a.db, { spaceId: TEST_SPACE })
    await a.db.sessions.put(session("local-only"))
    const first = await engineFor(a, { locks })
    await until(() => service.hanging() === 1)

    first.engine.stop()
    await until(() => service.hanging() === 0)
    service.restore()
    const second = await engineFor(a, { locks })
    await until(() => second.engine.status().kind !== "follower")
    second.engine.stop()
    closeAll(devices)
  })

  it("joins as soon as it is asked to sync, not after the whole back-off", async () => {
    const { devices } = await syncedDevices(["a"])
    const a = devices[0] as SyncDevice
    await disarm(a.db, { spaceId: TEST_SPACE })
    const offline = jest
      .spyOn(a.context.api, "pullOps")
      .mockRejectedValue(new Error("temporarily offline"))
    const { engine } = await engineFor(a, { delays: SLOW })
    await until(() => syncState(engine)?.error === "temporarily offline")
    offline.mockRestore()
    engine.syncNow()
    await until(() => syncState(engine)?.live === "poll" && syncState(engine)?.error === null)
    engine.stop()
    closeAll(devices)
  })

  describe("with one live socket", () => {
    const events = new EventTarget()
    beforeEach(() => {
      Object.assign(globalThis, {
        window: {
          addEventListener: events.addEventListener.bind(events),
          removeEventListener: events.removeEventListener.bind(events),
        },
      })
    })
    afterEach(() => {
      delete (globalThis as { window?: unknown }).window
    })

    it("keeps one when the network returns before the scheduled retry (S02)", async () => {
      const { server, devices } = await syncedDevices(["a"])
      const a = devices[0] as SyncDevice
      const hub = socketHub(server)
      const { engine } = await engineFor(a, {
        openSocket: hub.open,
        delays: { ...FAST, retryMs: () => 60 },
      })
      await until(() => syncState(engine)?.live === "socket")

      hub.live()[0]!.drop()
      expect(syncState(engine)?.live).toBe("poll")
      events.dispatchEvent(new Event("online"))
      events.dispatchEvent(new Event("online"))
      await until(() => syncState(engine)?.live === "socket")
      // Past the retry that the drop had scheduled.
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(hub.sockets).toHaveLength(2)
      expect(hub.live()).toHaveLength(1)

      engine.stop()
      expect(hub.live()).toHaveLength(0)
      const pings = hub.sockets.map((socket) => socket.sent.length)
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(hub.sockets.map((socket) => socket.sent.length)).toEqual(pings)
      hub.dispose()
      closeAll(devices)
    })
  })

  it("polls again when the socket goes silent, and takes a new one (S03)", async () => {
    const { server, devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const hub = socketHub(server)
    const { engine, statuses } = await engineFor(b, { openSocket: hub.open })
    await until(() => syncState(engine)?.live === "socket")
    // An answering peer stays, however long nothing is announced.
    await until(() => hub.sockets[0]!.sent.length >= 4)
    expect(hub.sockets).toHaveLength(1)

    const silent = hub.sockets[0]!
    silent.answering = false
    silent.receive = () => undefined
    await until(() => silent.closed)
    expect(statuses.at(-1)).toMatchObject({ kind: "running", live: "poll" })
    await a.db.sessions.put(session("from-a"))
    await a.round({ pushOnly: true })
    await until(async () => (await b.db.sessions.get("from-a")) !== undefined)
    await until(() => syncState(engine)?.live === "socket")
    expect(hub.live()).toHaveLength(1)
    engine.stop()
    hub.dispose()
    closeAll(devices)
  })

  it("polls when a socket never finishes opening, and gives the attempt up (S03)", async () => {
    const { devices } = await syncedDevices(["a"])
    const a = devices[0] as SyncDevice
    const attempts: AbortSignal[] = []
    const { engine } = await engineFor(a, {
      delays: { ...SLOW, openMs: 20 },
      openSocket: (_url, { signal }) => {
        attempts.push(signal!)
        return new Promise(() => undefined)
      },
    })
    await until(() => syncState(engine)?.live === "poll")
    expect(attempts.map((signal) => signal.aborted)).toEqual([true])
    engine.stop()
    closeAll(devices)
  })

  it("makes the snapshot the service asks for, once, and a new device takes it in", async () => {
    const server = testServer({ snapshotTailOps: 2 })
    const { devices } = await syncedDevices(["a", "b"], server)
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const first = await engineFor(a)
    await until(() => running(first.engine))
    await a.db.sessions.bulkPut([session("s1"), session("s2")])
    await until(() => server.snapshots.length === 1)
    await a.db.sessions.bulkPut([session("s3"), session("s4")])
    await until(() => server.snapshots.length === 2)
    expect(server.calls.filter((call) => call === "POST /snapshots")).toHaveLength(2)

    const second = await engineFor(b)
    await until(async () => (await b.db.sessions.count()) === 4)
    await until(() => syncState(second.engine)?.lastSyncedAt != null)
    expect(
      second.statuses.some((status) => status.kind === "running" && status.restoring !== null)
    ).toBe(true)
    expect(syncState(second.engine)).toMatchObject({ restoring: null, error: null })
    first.engine.stop()
    second.engine.stop()
    closeAll(devices)
  })

  it("does not try a snapshot again right after one failed, nor show it as a sync failure", async () => {
    const server = testServer({ snapshotTailOps: 1 })
    const { devices } = await syncedDevices(["a"], server)
    const a = devices[0] as SyncDevice
    const { engine } = await engineFor(a)
    const open = jest
      .spyOn(Object.getPrototypeOf(a.context.api) as typeof a.context.api, "openSnapshot")
      .mockRejectedValue(new Error("the upload broke"))
    try {
      await a.db.sessions.put(session("s1"))
      await until(() => open.mock.calls.length === 1)
      const pulls = () => server.calls.filter((call) => call === "GET /ops").length
      const before = pulls()
      engine.syncNow()
      await a.db.sessions.put(session("s2"))
      await until(() => pulls() > before + 1)
      expect(open).toHaveBeenCalledTimes(1)
      expect(syncState(engine)?.error).toBeNull()
    } finally {
      open.mockRestore()
      engine.stop()
      closeAll(devices)
    }
  })
})
