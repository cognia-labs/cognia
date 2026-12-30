import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { createIntegrationAccount, updateIntegrationAccount } from "@/lib/db/integrations"
import { dispatchDiagnostic } from "@/lib/diagnostics/bus"
import { detectPlatform } from "@/lib/platform/detect"
import { transport } from "@/lib/tauri"
import type { PluginIntegrationDef } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { publishIntegrationEvent } from "./events"
import {
  __resetIntegrationRegistryForTesting,
  registerIntegrationDefinitions,
  unregisterIntegrationsByPlugin,
} from "./registry"
import {
  drainIntegrationIngress,
  getIntegrationIngressDeadletter,
  INGRESS_DELIVERY_TIMEOUT_MS,
  INGRESS_DRAIN_INTERVAL_MS,
  installIntegrationIngressRuntime,
  listIntegrationIngressDeadletterPage,
  listIntegrationIngressDeadletters,
  REGISTRY_SETTLE_MS,
  requeueIntegrationIngressDeadletter,
  retryIntegrationIngressDeadletter,
  syncIntegrationIngressRoutes,
  unregisterIngress,
} from "./ingress-client"

jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  transport: { call: jest.fn(), subscribe: jest.fn(() => jest.fn()) },
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: jest.fn(() => "tauri"),
}))
jest.mock("./events", () => ({
  publishIntegrationEvent: jest.fn(async () => ({ inserted: true })),
}))
jest.mock("@/lib/diagnostics/bus", () => ({ dispatchDiagnostic: jest.fn() }))

/** The Host's spool and listener, reduced to what the client relies on. */
interface HeldRow {
  routeId: string
  deliveryId: string
  attempts: number
  claimToken?: string
  dueAt: number
}
let rows: HeldRow[]
let registered: Map<string, { enabled: boolean; pluginId: string }>
let claims = 0
let refuseRegister: (routeId: string) => boolean
const dead: string[] = []

const calls = (command: string) =>
  jest.mocked(transport.call).mock.calls.filter(([name]) => name === command)

function enqueue(routeId: string, ...ids: string[]): void {
  for (const deliveryId of ids) rows.push({ routeId, deliveryId, attempts: 0, dueAt: 0 })
}

async function host(command: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const held = () =>
    rows.find(
      (row) =>
        row.routeId === args.routeId &&
        row.deliveryId === args.deliveryId &&
        row.claimToken === args.claimToken
    )
  switch (command) {
    case "integration_ingress_register": {
      const input = args.input as { routeId: string; enabled: boolean; pluginId: string }
      if (refuseRegister(input.routeId)) throw new Error("listener unavailable")
      registered.set(input.routeId, input)
      return null
    }
    case "integration_ingress_unregister":
      registered.delete(args.routeId as string)
      return null
    case "integration_ingress_poll": {
      const due = rows.filter(
        (row) => (args.routeIds as string[]).includes(row.routeId) && row.dueAt <= Date.now()
      )
      return due.slice(0, args.limit as number).map((row) => {
        claims += 1
        row.claimToken = `claim-${claims}`
        row.dueAt = Date.now() + 5 * 60_000
        return {
          routeId: row.routeId,
          deliveryId: row.deliveryId,
          headers: {},
          body: "{}",
          receivedAt: "2026-07-28T00:00:00.000Z",
          attempts: row.attempts,
          claimToken: row.claimToken,
          claimExpiresAt: row.dueAt,
        }
      })
    }
    case "integration_ingress_ack": {
      const row = held()
      if (row) rows.splice(rows.indexOf(row), 1)
      return row !== undefined
    }
    case "integration_ingress_nack": {
      const row = held()
      if (!row) return false
      row.claimToken = undefined
      row.dueAt = Date.now() + 60_000
      if (!args.release) row.attempts += 1
      if (row.attempts >= 5) {
        rows.splice(rows.indexOf(row), 1)
        dead.push(row.deliveryId)
      }
      return true
    }
    default:
      throw new Error(`unexpected ${command}`)
  }
}

const normalize = jest.fn()

function definition(id: string): PluginIntegrationDef {
  return {
    id,
    label: id,
    description: id,
    authStrategies: [],
    resourceKinds: [],
    eventTypes: [{ id: "issue.created", label: "Issue created" }],
    actions: [],
    ingress: {
      normalizer: "normalize",
      verification: { type: "hmac-sha256", signatureHeader: "x-signature", encoding: "hex" },
      deliveryIdHeader: "x-delivery-id",
    },
  } as unknown as PluginIntegrationDef
}

function loadPlugin(pluginId = "demo-delivery"): void {
  registerIntegrationDefinitions({
    pluginId,
    definitions: [definition("demo")],
    handlers: {},
    normalizers: { demo: normalize },
  })
}

async function seedAccount(
  name: string,
  over: { pluginId?: string; routeId?: string; enabled?: boolean } = {}
): Promise<string> {
  const pluginId = over.pluginId ?? "demo-delivery"
  const account = await createIntegrationAccount(pluginId, {
    integrationId: "demo",
    providerId: "demo",
    authSessionId: name,
    remoteAccountId: name,
    label: name,
    enabled: over.enabled ?? true,
  })
  await updateIntegrationAccount(pluginId, account.id, {
    ingressEndpoint: {
      id: `endpoint-${name}`,
      accountId: account.id,
      routeId: over.routeId ?? `route-${name}`,
      secretHandle: `secret-${name}`,
      enabled: true,
      createdAt: "",
      updatedAt: "",
    },
  })
  return account.id
}

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  jest.clearAllMocks()
  __resetIntegrationRegistryForTesting()
  rows = []
  registered = new Map()
  dead.length = 0
  refuseRegister = () => false
  jest.mocked(detectPlatform).mockReturnValue("tauri")
  jest.mocked(transport.call).mockImplementation(host as unknown as typeof transport.call)
  jest.mocked(transport.subscribe).mockReturnValue(jest.fn())
  normalize.mockReset().mockImplementation(async (delivery, context) => ({
    id: delivery.deliveryId,
    ...context,
  }))
  jest
    .mocked(publishIntegrationEvent)
    .mockReset()
    .mockResolvedValue({ inserted: true } as never)
  // A fresh runtime states every route anew.
  installIntegrationIngressRuntime()()
})
afterAll(fixture.dispose)

describe("routes", () => {
  it("registers each account's route once and sends only what changed", async () => {
    loadPlugin()
    const one = await seedAccount("one")
    await seedAccount("two")
    await expect(syncIntegrationIngressRoutes()).resolves.toBe(2)
    expect(calls("integration_ingress_register").map(([, args]) => args)).toContainEqual({
      input: expect.objectContaining({
        routeId: "route-one",
        pluginId: "demo-delivery",
        accountId: one,
        enabled: true,
        verification: expect.objectContaining({ secretHandle: "secret-one" }),
      }),
    })
    await syncIntegrationIngressRoutes()
    expect(calls("integration_ingress_register")).toHaveLength(2)
  })

  it("keeps the routes that work and tries again only the one that failed", async () => {
    loadPlugin()
    await seedAccount("one")
    await seedAccount("two")
    refuseRegister = (routeId) => routeId === "route-one"
    await expect(syncIntegrationIngressRoutes()).rejects.toThrow("listener unavailable")
    expect([...registered.keys()]).toEqual(["route-two"])

    refuseRegister = () => false
    await syncIntegrationIngressRoutes()
    expect([...registered.keys()].sort()).toEqual(["route-one", "route-two"])
    expect(calls("integration_ingress_register")).toHaveLength(3)
  })

  it("makes the listener refuse a paused account's events and takes them again on resume", async () => {
    loadPlugin()
    const account = await seedAccount("one")
    await syncIntegrationIngressRoutes()
    await updateIntegrationAccount("demo-delivery", account, { enabled: false })
    await syncIntegrationIngressRoutes()
    expect(registered.get("route-one")?.enabled).toBe(false)
    await updateIntegrationAccount("demo-delivery", account, { enabled: true })
    await syncIntegrationIngressRoutes()
    expect(registered.get("route-one")?.enabled).toBe(true)
  })

  it("takes down the route of an account or a plugin that is gone", async () => {
    loadPlugin()
    loadPlugin("other-delivery")
    const account = await seedAccount("one")
    await seedAccount("two", { pluginId: "other-delivery" })
    await syncIntegrationIngressRoutes()
    await getDb().integrationAccounts.delete(account)
    unregisterIntegrationsByPlugin("other-delivery")
    await expect(syncIntegrationIngressRoutes()).resolves.toBe(0)
    expect(registered.size).toBe(0)
    const taken = calls("integration_ingress_unregister").map(([, args]) => args)
    expect(taken).toHaveLength(2)
    expect(taken).toEqual(
      expect.arrayContaining([{ routeId: "route-one" }, { routeId: "route-two" }])
    )
  })

  it("keeps a shared route open while one of its accounts still receives", async () => {
    loadPlugin()
    const first = await seedAccount("one", { routeId: "shared" })
    await seedAccount("two", { routeId: "shared" })
    await updateIntegrationAccount("demo-delivery", first, { enabled: false })
    await expect(syncIntegrationIngressRoutes()).resolves.toBe(1)
    expect(registered.get("shared")?.enabled).toBe(true)
  })

  it("uses the same command plane in a headless brain and none in a browser", async () => {
    loadPlugin()
    await seedAccount("one")
    jest.mocked(detectPlatform).mockReturnValue("headless")
    await expect(syncIntegrationIngressRoutes()).resolves.toBe(1)
    jest.mocked(detectPlatform).mockReturnValue("web")
    jest.mocked(transport.call).mockClear()
    await expect(syncIntegrationIngressRoutes()).resolves.toBe(0)
    await expect(drainIntegrationIngress()).resolves.toBe(0)
    expect(transport.call).not.toHaveBeenCalled()
  })

  it("purges the queue only when the removal asks for it", async () => {
    await unregisterIngress({ routeId: "terminal" }, { purge: true })
    await unregisterIngress({ routeId: "temporary" })
    expect(calls("integration_ingress_unregister").map(([, args]) => args)).toEqual([
      { routeId: "terminal", purge: true },
      { routeId: "temporary" },
    ])
  })
})

describe("drain", () => {
  it("stores the event before it settles the delivery with its claim", async () => {
    loadPlugin()
    const account = await seedAccount("one")
    enqueue("route-one", "delivery-1")
    await expect(drainIntegrationIngress()).resolves.toBe(1)
    const [delivery, context] = normalize.mock.calls[0]
    expect(delivery).not.toHaveProperty("claimToken")
    expect(context).toEqual({
      pluginId: "demo-delivery",
      integrationId: "demo",
      accountId: account,
    })
    expect(publishIntegrationEvent).toHaveBeenCalledWith(
      "demo-delivery",
      expect.objectContaining({ id: "delivery-1" })
    )
    expect(calls("integration_ingress_ack")[0]?.[1]).toEqual({
      routeId: "route-one",
      deliveryId: "delivery-1",
      claimToken: expect.stringMatching(/^claim-/),
    })
    expect(rows).toHaveLength(0)
  })

  it("charges one attempt for five wakes at once and looks again after the run", async () => {
    loadPlugin()
    await seedAccount("one")
    enqueue("route-one", "bad")
    let fail!: () => void
    normalize.mockImplementationOnce(
      () => new Promise((_, reject) => (fail = () => reject(new Error("bad payload"))))
    )
    const drains = Array.from({ length: 5 }, () => drainIntegrationIngress())
    while (!fail) await new Promise((resolve) => setTimeout(resolve, 0))
    enqueue("route-one", "arrived-meanwhile")
    void drainIntegrationIngress()
    fail()
    await Promise.all(drains)
    expect(calls("integration_ingress_nack")).toHaveLength(1)
    expect(rows).toEqual([expect.objectContaining({ deliveryId: "bad", attempts: 1 })])
    expect(normalize).toHaveBeenCalledTimes(2)
  })

  it("works off a backlog of several pages without waiting for another wake", async () => {
    loadPlugin()
    await seedAccount("one")
    enqueue("route-one", ...Array.from({ length: 251 }, (_, index) => `delivery-${index}`))
    await expect(drainIntegrationIngress()).resolves.toBe(251)
    expect(calls("integration_ingress_poll")).toHaveLength(3)
  })

  it("never claims for a paused account or a plugin that is not loaded", async () => {
    loadPlugin()
    const paused = await seedAccount("one", { enabled: false })
    await seedAccount("two", { pluginId: "other-delivery" })
    enqueue("route-one", "frozen")
    enqueue("route-two", "early")
    for (let round = 0; round < 6; round += 1) await drainIntegrationIngress()
    expect(calls("integration_ingress_poll")).toHaveLength(0)
    expect(rows.map((row) => row.attempts)).toEqual([0, 0])

    await updateIntegrationAccount("demo-delivery", paused, { enabled: true })
    loadPlugin("other-delivery")
    await expect(drainIntegrationIngress()).resolves.toBe(2)
  })

  it("gives back untried what an account paused in the middle of a page left", async () => {
    loadPlugin()
    const account = await seedAccount("one")
    enqueue("route-one", "first", "second")
    normalize.mockImplementationOnce(async (delivery) => {
      unregisterIntegrationsByPlugin("demo-delivery")
      return { id: delivery.deliveryId, accountId: account }
    })
    await expect(drainIntegrationIngress()).resolves.toBe(1)
    expect(calls("integration_ingress_nack").map(([, args]) => args)).toEqual([
      expect.objectContaining({ deliveryId: "second", release: true }),
    ])
    expect(rows[0]?.attempts).toBe(0)
  })

  it("lets a plugin that never answers delay only its own account", async () => {
    loadPlugin()
    await seedAccount("one")
    await seedAccount("two")
    enqueue("route-one", "hangs", "behind")
    enqueue("route-two", "quick")
    let answer!: (event: unknown) => void
    normalize.mockImplementation((delivery) =>
      delivery.deliveryId === "hangs"
        ? new Promise((resolve) => (answer = resolve))
        : Promise.resolve({ id: delivery.deliveryId })
    )
    jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick", "setImmediate"] })
    try {
      const drain = drainIntegrationIngress()
      const settle = async (done: () => boolean) => {
        while (!done()) await new Promise((resolve) => setImmediate(resolve))
      }
      await settle(() => calls("integration_ingress_ack").length === 1)
      expect(calls("integration_ingress_ack")[0]?.[1]).toMatchObject({ deliveryId: "quick" })
      await jest.advanceTimersByTimeAsync(INGRESS_DELIVERY_TIMEOUT_MS)
      await expect(drain).resolves.toBe(1)
    } finally {
      jest.useRealTimers()
    }
    expect(calls("integration_ingress_nack").map(([, args]) => args)).toEqual([
      expect.not.objectContaining({ release: true }),
      expect.objectContaining({ deliveryId: "behind", release: true }),
    ])
    // Its late answer belongs to an attempt that was already given back.
    answer({ id: "hangs" })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(publishIntegrationEvent).toHaveBeenCalledTimes(1)
  })

  it("reports the failing stage before it hands the delivery back", async () => {
    loadPlugin()
    await seedAccount("one")
    enqueue("route-one", "delivery-1")
    jest.mocked(publishIntegrationEvent).mockRejectedValueOnce(new Error("publish failed"))
    await expect(drainIntegrationIngress()).resolves.toBe(0)
    expect(dispatchDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "serverError",
        source: "connector",
        message: "publish failed",
        meta: { extra: { stage: "publish", routeId: "route-one", deliveryId: "delivery-1" } },
      }),
      { kind: "background" },
      { unverifiedReason: "integration ingress handler error has no retained producer" }
    )
    expect(rows[0]).toMatchObject({ attempts: 1 })
  })
})

describe("dead letters", () => {
  const letter = (deliveryId: string) => ({
    routeId: "route-one",
    deliveryId,
    receivedAt: "2026-07-28T00:00:00.000Z",
    attempts: 5,
    reason: "attemptsExhausted",
    failedAt: 1,
    expiresAt: 2,
  })

  it("asks the Host for this account's route only and walks every page", async () => {
    const account = await seedAccount("one")
    jest.mocked(transport.call).mockImplementation((async (
      command: string,
      args: { routeId: string; pageToken?: string }
    ) => {
      expect(command).toBe("integration_ingress_deadletters")
      expect(args.routeId).toBe("route-one")
      return args.pageToken
        ? { items: [letter("b")], total: 2, waiting: 3 }
        : { items: [letter("a")], nextPageToken: "next", total: 2, waiting: 3 }
    }) as never)
    const all = await listIntegrationIngressDeadletters("demo-delivery", account)
    expect(all.map((row) => row.deliveryId)).toEqual(["a", "b"])
    await expect(
      listIntegrationIngressDeadletterPage("demo-delivery", account, { pageSize: 1 })
    ).resolves.toMatchObject({ total: 2, waiting: 3, nextPageToken: "next" })
    await expect(listIntegrationIngressDeadletterPage("another-plugin", account)).resolves.toEqual({
      items: [],
      total: 0,
      waiting: 0,
    })
  })

  it("tells a full queue from a retry and refuses another account's route", async () => {
    const account = await seedAccount("one")
    const answers = ["queueFull", "requeued", { deliveryId: "a", body: "{}" }]
    jest.mocked(transport.call).mockImplementation((async () => answers.shift()) as never)
    const target = ["demo-delivery", account, "route-one", "a"] as const
    await expect(retryIntegrationIngressDeadletter(...target)).resolves.toBe("queueFull")
    await expect(requeueIntegrationIngressDeadletter(...target)).resolves.toBe(true)
    await expect(getIntegrationIngressDeadletter(...target)).resolves.toMatchObject({ body: "{}" })
    await expect(
      retryIntegrationIngressDeadletter("demo-delivery", account, "route-two", "a")
    ).rejects.toThrow("does not belong")
  })
})

describe("runtime", () => {
  const until = async (done: () => boolean) => {
    for (let round = 0; round < 200 && !done(); round += 1)
      await new Promise((resolve) => setTimeout(resolve, 5))
    expect(done()).toBe(true)
  }

  it("listens for wakes first and follows the account table and the plugins", async () => {
    const account = await seedAccount("one")
    enqueue("route-one", "waiting")
    const dispose = installIntegrationIngressRuntime()
    try {
      expect(transport.subscribe).toHaveBeenCalledWith(
        "integration:delivery-available",
        expect.any(Function)
      )
      expect(transport.call).not.toHaveBeenCalled()
      // The plugin arrives after the runtime; nothing was lost or charged.
      loadPlugin()
      await new Promise((resolve) => setTimeout(resolve, REGISTRY_SETTLE_MS))
      await until(() => rows.length === 0)
      expect(registered.get("route-one")?.enabled).toBe(true)

      // Straight to the table, the way a sync writes it.
      await getDb().integrationAccounts.update(account, { enabled: false })
      await until(() => registered.get("route-one")?.enabled === false)
      await getDb().integrationAccounts.delete(account)
      await until(() => !registered.has("route-one"))
    } finally {
      dispose()
    }
  })

  it("recovers a route the listener refused at start without any change", async () => {
    loadPlugin()
    await seedAccount("one")
    refuseRegister = () => true
    // Only the runtime's own interval is held; the database keeps real timers.
    jest.useFakeTimers({
      doNotFake: [
        "Date",
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "setImmediate",
        "clearImmediate",
        "setTimeout",
        "clearTimeout",
      ],
    })
    const dispose = installIntegrationIngressRuntime()
    try {
      await until(() => calls("integration_ingress_register").length === 1)
      await until(() => jest.mocked(dispatchDiagnostic).mock.calls.length === 1)
      jest.advanceTimersByTime(INGRESS_DRAIN_INTERVAL_MS)
      await until(() => calls("integration_ingress_register").length === 2)
      refuseRegister = () => false
      jest.advanceTimersByTime(INGRESS_DRAIN_INTERVAL_MS)
      await until(() => registered.has("route-one"))
      // The same refusal twice is one report.
      expect(dispatchDiagnostic).toHaveBeenCalledTimes(1)
    } finally {
      dispose()
      jest.useRealTimers()
    }
  })

  it("stops everything it started", async () => {
    loadPlugin()
    await seedAccount("one")
    const unsubscribe = jest.fn()
    jest.mocked(transport.subscribe).mockReturnValue(unsubscribe)
    const dispose = installIntegrationIngressRuntime()
    await until(() => calls("integration_ingress_poll").length > 0)
    dispose()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    jest.mocked(transport.call).mockClear()
    await seedAccount("two")
    loadPlugin()
    await new Promise((resolve) => setTimeout(resolve, REGISTRY_SETTLE_MS + 50))
    expect(transport.call).not.toHaveBeenCalled()
  })
})
