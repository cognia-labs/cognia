/**
 * Tests for Plugin Message Bus
 */

import {
  MessageBus,
  getMessageBus,
  resetMessageBus,
  createEventAPI,
  emitSystemBusEvent,
  SystemEvents,
  BusNamespaceError,
  BusPayloadTooLargeError,
  type BusEvent,
} from "./message-bus"
import { PLUGIN_MESSAGE_HISTORY_MAX, PLUGIN_MESSAGE_MAX_BYTES } from "./constants"
import {
  HOST_BACKGROUND,
  pluginExecutionContext,
  withPluginExecutionContext,
} from "../core/invocation-identity"
import { invalidateBootCapability, markBootCapabilityReady } from "@/lib/boot/capabilities"
import catalog from "@/packages/plugin-contract/contract/catalog.json"
import {
  initializePluginPermissions,
  revokePluginPermissions,
} from "@/lib/plugin/api/permission-api"

describe("MessageBus", () => {
  it("binds a recipient to the emitting Host operation and refuses runless delivery", async () => {
    const events = new MessageBus()
    const seen: unknown[] = []
    events.on(
      "bound",
      async () => {
        await Promise.resolve()
        seen.push(pluginExecutionContext("target"))
      },
      { source: { type: "plugin", id: "target" } }
    )
    await withPluginExecutionContext("sender", { executionRunId: "service" }, async () => {
      events.emitFromPlugin("sender", "bound", {})
      await Promise.resolve()
      await Promise.resolve()
    })
    events.emit("bound", {}, { type: "system", id: "host" })
    await Promise.resolve()
    await Promise.resolve()
    expect(seen).toEqual([{ executionRunId: "service" }, HOST_BACKGROUND])
  })
  let bus: MessageBus

  beforeEach(() => {
    resetMessageBus()
    bus = new MessageBus()
  })

  afterEach(() => {
    bus.clear()
  })

  describe("history cap defaults", () => {
    it("uses PLUGIN_MESSAGE_HISTORY_MAX as the default cap (parity with PluginIPC)", () => {
      const tinyBus = new MessageBus({ maxHistory: 3 })
      try {
        for (let i = 0; i < 5; i += 1) {
          tinyBus.emit("test-event", { data: i }, { type: "plugin", id: "plugin-a" })
        }
        expect(tinyBus.getHistory().length).toBe(3)
      } finally {
        tinyBus.clear()
      }
      // The constant guarantees ≥500 — sourced from the shared module.
      expect(PLUGIN_MESSAGE_HISTORY_MAX).toBeGreaterThanOrEqual(500)
    })
  })

  describe("Event Emission", () => {
    it("should emit events", () => {
      const handler = jest.fn()
      bus.on("test-event", handler)

      bus.emit("test-event", { data: "test" }, { type: "plugin", id: "plugin-a" })

      expect(handler).toHaveBeenCalled()
      const event = handler.mock.calls[0][0] as BusEvent
      expect(event.type).toBe("test-event")
      expect(event.payload).toEqual({ data: "test" })
      expect(event.source.id).toBe("plugin-a")
    })

    it("should emit from plugin helper", () => {
      const handler = jest.fn()
      bus.on("plugin-event", handler)

      bus.emitFromPlugin("my-plugin", "plugin-event", { value: 123 })

      expect(handler).toHaveBeenCalled()
      const event = handler.mock.calls[0][0] as BusEvent
      expect(event.source.type).toBe("plugin")
      expect(event.source.id).toBe("my-plugin")
    })

    it("should emit from system helper", () => {
      const handler = jest.fn()
      bus.on(SystemEvents.APP_READY, handler)

      bus.emitFromSystem(SystemEvents.APP_READY, {})

      expect(handler).toHaveBeenCalled()
      const event = handler.mock.calls[0][0] as BusEvent
      expect(event.source.type).toBe("system")
    })

    it("rejects a plugin-sourced emit under the reserved system: namespace", () => {
      expect(() =>
        bus.emit(SystemEvents.AGENT_COMPLETED, {}, { type: "plugin", id: "spoofer" })
      ).toThrow(BusNamespaceError)
    })

    it("allows the host to emit under the reserved namespace", () => {
      const handler = jest.fn()
      bus.on(SystemEvents.AGENT_COMPLETED, handler)
      expect(() =>
        bus.emitFromSystem(SystemEvents.AGENT_COMPLETED, { sessionId: "s" })
      ).not.toThrow()
      expect(handler).toHaveBeenCalled()
    })

    it("rejects an oversized payload", () => {
      const huge = { blob: "x".repeat(PLUGIN_MESSAGE_MAX_BYTES + 1) }
      expect(() => bus.emit("big", huge, { type: "system", id: "test" })).toThrow(
        BusPayloadTooLargeError
      )
    })
  })

  describe("Subscriptions", () => {
    it("should subscribe to events", () => {
      const handler = jest.fn()
      const unsubscribe = bus.on("event", handler)

      expect(typeof unsubscribe).toBe("function")
    })

    it("should handle once subscriptions", () => {
      const handler = jest.fn()
      bus.once("once-event", handler)

      bus.emit("once-event", {}, { type: "system", id: "test" })
      bus.emit("once-event", {}, { type: "system", id: "test" })

      expect(handler).toHaveBeenCalledTimes(1)
    })

    it.each(["again", /again/, "*"])("hears a %s event once, whatever it does with it", (type) => {
      const heard: unknown[] = []
      const emit = (n: number) => bus.emit("again", n, { type: "system", id: "test" })
      // Hears the first event before the once listener and sends the second.
      bus.on("again", ({ payload }) => payload === 1 && emit(2), { priority: 1 })
      bus.once(type, ({ payload }) => {
        heard.push(payload)
        emit(3)
        throw new Error("handler bug")
      })
      emit(1)
      emit(4)
      expect(heard).toEqual([2])
    })

    it("should unsubscribe correctly", () => {
      const handler = jest.fn()
      const unsubscribe = bus.on("event", handler)

      unsubscribe()

      bus.emit("event", {}, { type: "system", id: "test" })

      expect(handler).not.toHaveBeenCalled()
    })

    it("should unsubscribe all by source", () => {
      const handler1 = jest.fn()
      const handler2 = jest.fn()

      bus.on("event-1", handler1, { source: { type: "plugin", id: "plugin-a" } })
      bus.on("event-2", handler2, { source: { type: "plugin", id: "plugin-a" } })

      bus.offAll("plugin-a")

      bus.emit("event-1", {}, { type: "system", id: "test" })
      bus.emit("event-2", {}, { type: "system", id: "test" })

      expect(handler1).not.toHaveBeenCalled()
      expect(handler2).not.toHaveBeenCalled()
    })
  })

  describe("Pattern Matching", () => {
    it("should match exact event types", () => {
      const handler = jest.fn()
      bus.on("exact-event", handler)

      bus.emit("exact-event", {}, { type: "system", id: "test" })
      bus.emit("other-event", {}, { type: "system", id: "test" })

      expect(handler).toHaveBeenCalledTimes(1)
    })

    it("should match regex patterns", () => {
      const handler = jest.fn()
      bus.on(/^plugin:.*/, handler)

      bus.emit("plugin:loaded", {}, { type: "system", id: "test" })
      bus.emit("plugin:enabled", {}, { type: "system", id: "test" })
      bus.emit("system:ready", {}, { type: "system", id: "test" })

      expect(handler).toHaveBeenCalledTimes(2)
    })

    it.each([/topic/, /topic/g, /topic/y, /topic/gy])("matches %s anew each time", (pattern) => {
      const handler = jest.fn()
      bus.on(pattern, handler)
      for (let n = 0; n < 4; n += 1) bus.emit("topic", n, { type: "system", id: "test" })
      expect(handler).toHaveBeenCalledTimes(4)
      expect(bus.getHistory({ eventType: pattern })).toHaveLength(4)
      expect(bus.replay(pattern, jest.fn())).toBe(4)
      expect(pattern.lastIndex).toBe(0)
    })

    it("should match wildcard subscriptions", () => {
      const handler = jest.fn()
      bus.on("*", handler)

      bus.emit("event-1", {}, { type: "system", id: "test" })
      bus.emit("event-2", {}, { type: "system", id: "test" })

      expect(handler).toHaveBeenCalledTimes(2)
    })
  })

  describe("Event Filtering", () => {
    it("should filter by source type", () => {
      const handler = jest.fn()
      bus.on("event", handler, { filter: { sourceType: "plugin" } })

      bus.emit("event", {}, { type: "plugin", id: "plugin-a" })
      bus.emit("event", {}, { type: "system", id: "system" })

      expect(handler).toHaveBeenCalledTimes(1)
    })

    it("should filter by source id", () => {
      const handler = jest.fn()
      bus.on("event", handler, { filter: { sourceId: "plugin-a" } })

      bus.emit("event", {}, { type: "plugin", id: "plugin-a" })
      bus.emit("event", {}, { type: "plugin", id: "plugin-b" })

      expect(handler).toHaveBeenCalledTimes(1)
    })

    it("should filter by metadata", () => {
      const handler = jest.fn()
      bus.on("event", handler, { filter: { metadata: { priority: "high" } } })

      bus.emit("event", {}, { type: "system", id: "test" }, { priority: "high" })
      bus.emit("event", {}, { type: "system", id: "test" }, { priority: "low" })

      expect(handler).toHaveBeenCalledTimes(1)
    })
  })

  describe("Priority", () => {
    it("should execute handlers in priority order", () => {
      const order: number[] = []

      bus.on("event", () => order.push(1), { priority: 1 })
      bus.on("event", () => order.push(3), { priority: 3 })
      bus.on("event", () => order.push(2), { priority: 2 })

      bus.emit("event", {}, { type: "system", id: "test" })

      expect(order).toEqual([3, 2, 1])
    })
  })

  describe("Event History", () => {
    it("should record event history", () => {
      bus.emit("event-1", { a: 1 }, { type: "system", id: "test" })
      bus.emit("event-2", { b: 2 }, { type: "system", id: "test" })

      const history = bus.getHistory()
      expect(history.length).toBe(2)
    })

    it("should filter history by event type", () => {
      bus.emit("type-a", {}, { type: "system", id: "test" })
      bus.emit("type-b", {}, { type: "system", id: "test" })

      const history = bus.getHistory({ eventType: "type-a" })
      expect(history.length).toBe(1)
      expect(history[0].type).toBe("type-a")
    })

    it("should clear history", () => {
      bus.emit("event", {}, { type: "system", id: "test" })
      bus.clearHistory()

      expect(bus.getHistory().length).toBe(0)
    })
  })

  describe("Event Replay", () => {
    it("should replay recent events", () => {
      const handler = jest.fn()

      bus.emit("event", { n: 1 }, { type: "system", id: "test" })
      bus.emit("event", { n: 2 }, { type: "system", id: "test" })

      const count = bus.replay("event", handler)

      expect(count).toBe(2)
      expect(handler).toHaveBeenCalledTimes(2)
    })

    it("should respect replay limit", () => {
      const handler = jest.fn()

      for (let i = 0; i < 5; i++) {
        bus.emit("event", { n: i }, { type: "system", id: "test" })
      }

      const count = bus.replay("event", handler, { limit: 2 })

      expect(count).toBe(2)
    })
  })

  describe("Stats", () => {
    it("should return correct stats", () => {
      bus.on("event-1", () => {})
      bus.on(/pattern/, () => {})
      bus.on("*", () => {})

      bus.emit("event", {}, { type: "system", id: "test" })

      const stats = bus.getStats()
      expect(stats.totalSubscriptions).toBe(1)
      expect(stats.patternSubscriptions).toBe(1)
      expect(stats.wildcardSubscriptions).toBe(1)
      expect(stats.historySize).toBe(1)
    })
  })
})

describe("createEventAPI", () => {
  beforeEach(() => {
    resetMessageBus()
    // Grant the bus permissions via the manifest-permission flow so the
    // gated façade methods are reachable.
    initializePluginPermissions("my-plugin", ["events:publish", "events:subscribe"])
  })

  afterEach(() => {
    revokePluginPermissions("my-plugin")
    revokePluginPermissions("ungated-plugin")
  })

  it("should create an event API for a plugin", () => {
    const api = createEventAPI("my-plugin")

    expect(api.emit).toBeDefined()
    expect(api.on).toBeDefined()
    expect(api.once).toBeDefined()
    expect(api.off).toBeDefined()
    expect(api.offAll).toBeDefined()
    expect(api.getHistory).toBeDefined()
  })

  it.each([
    ["emit", "events:publish"],
    ["on", "events:subscribe"],
    ["once", "events:subscribe"],
    ["getHistory", "events:subscribe"],
    ["off", null],
    ["offAll", null],
  ] as const)(
    "keeps catalog permissions aligned with the %s runtime gate",
    (method, permission) => {
      const contract = catalog.apiNamespaces
        .find((namespace) => namespace.id === "events")
        ?.methods.find((entry) => entry.id === `events.bus.${method}`)
      expect(contract?.requiredPermissions).toEqual(permission ? [permission] : [])

      initializePluginPermissions("ungated-plugin", [])
      const api = createEventAPI("ungated-plugin")
      const invoke: Record<keyof typeof api, () => unknown> = {
        emit: () => api.emit("test", {}),
        on: () => api.on("test", jest.fn()),
        once: () => api.once("test", jest.fn()),
        getHistory: () => api.getHistory(),
        off: () => api.off("missing-subscription"),
        offAll: () => api.offAll(),
      }

      if (permission) {
        expect(invoke[method]).toThrow(permission)
      } else {
        expect(invoke[method]).not.toThrow()
      }

      initializePluginPermissions("ungated-plugin", permission ? [permission] : [])
      expect(invoke[method]).not.toThrow()
    }
  )

  it("should emit events with correct source", () => {
    const api = createEventAPI("my-plugin")
    const bus = getMessageBus()
    const handler = jest.fn()

    bus.on("test", handler)
    api.emit("test", { data: 123 })

    expect(handler).toHaveBeenCalled()
    const event = handler.mock.calls[0][0] as BusEvent
    expect(event.source.id).toBe("my-plugin")
    expect(event.source.type).toBe("plugin")
  })

  it("rejects emit without the events:publish permission", () => {
    // `ungated-plugin` declared no bus permissions.
    initializePluginPermissions("ungated-plugin", [])
    const api = createEventAPI("ungated-plugin")
    expect(() => api.emit("test", {})).toThrow(/events:publish/)
  })

  it("rejects subscribe / getHistory without the events:subscribe permission", () => {
    initializePluginPermissions("ungated-plugin", ["events:publish"])
    const api = createEventAPI("ungated-plugin")
    // publish is allowed, subscribe is not.
    expect(() => api.emit("test", {})).not.toThrow()
    expect(() => api.on("test", jest.fn())).toThrow(/events:subscribe/)
    expect(() => api.getHistory()).toThrow(/events:subscribe/)
  })

  it("still rejects a plugin emitting under the reserved namespace even when permitted", () => {
    const api = createEventAPI("my-plugin")
    expect(() => api.emit(SystemEvents.SESSION_CREATED, {})).toThrow(BusNamespaceError)
  })
})

// X02: a plugin enabled after the start waited for a signal that had been given.
describe("the ready signal, for a plugin that subscribes late", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  beforeEach(() => {
    resetMessageBus()
    for (const id of ["early", "late"]) initializePluginPermissions(id, ["events:subscribe"])
  })
  afterEach(() => {
    for (const id of ["early", "late"]) revokePluginPermissions(id)
    invalidateBootCapability("plugin-runtime")
  })

  it("comes with the start for one that waits already, and once", async () => {
    const heard = jest.fn()
    createEventAPI("early").on(SystemEvents.APP_READY, heard)
    await settle()
    expect(heard).not.toHaveBeenCalled()
    markBootCapabilityReady("plugin-runtime")
    emitSystemBusEvent(SystemEvents.APP_READY, {})
    await settle()
    expect(heard).toHaveBeenCalledTimes(1)
  })

  it("is given to one that comes later, and to nobody else", async () => {
    markBootCapabilityReady("plugin-runtime")
    const early = jest.fn()
    getMessageBus().on(SystemEvents.APP_READY, early)
    const [on, once, other, left] = [jest.fn(), jest.fn(), jest.fn(), jest.fn()]
    const api = createEventAPI("late")
    api.on(SystemEvents.APP_READY, on)
    api.once(SystemEvents.APP_READY, once)
    api.on(SystemEvents.THEME_CHANGED, other)
    api.on(SystemEvents.APP_READY, left)()
    expect(on).not.toHaveBeenCalled()
    await settle()
    expect(on).toHaveBeenCalledTimes(1)
    expect(on.mock.calls[0][0]).toMatchObject({
      type: SystemEvents.APP_READY,
      source: { type: "system", id: "cognia" },
    })
    expect(once).toHaveBeenCalledTimes(1)
    for (const silent of [early, other, left]) expect(silent).not.toHaveBeenCalled()
    // The one-time subscription is spent; the other hears the next start.
    emitSystemBusEvent(SystemEvents.APP_READY, {})
    expect(once).toHaveBeenCalledTimes(1)
    expect(on).toHaveBeenCalledTimes(2)
  })
})

describe("emitSystemBusEvent (host helper)", () => {
  beforeEach(() => {
    resetMessageBus()
  })

  // Regression guard: the dormant SystemEvents must actually reach a host
  // subscriber when emitted through the helper that the chat / session / team
  // seams call. A `system:*` subscriber receives every lifecycle signal.
  it("delivers system events to a /^system:/ subscriber", () => {
    const handler = jest.fn()
    getMessageBus().on(/^system:/, handler)

    emitSystemBusEvent(SystemEvents.SESSION_CREATED, { sessionId: "s1" })
    emitSystemBusEvent(SystemEvents.AGENT_STARTED, { sessionId: "s1" })
    emitSystemBusEvent(SystemEvents.AGENT_COMPLETED, { sessionId: "s1" })

    expect(handler).toHaveBeenCalledTimes(3)
    const types = handler.mock.calls.map((c) => (c[0] as BusEvent).type)
    expect(types).toEqual([
      SystemEvents.SESSION_CREATED,
      SystemEvents.AGENT_STARTED,
      SystemEvents.AGENT_COMPLETED,
    ])
    expect((handler.mock.calls[0][0] as BusEvent).source.type).toBe("system")
  })

  it("swallows an emit failure so the host action is never blocked", () => {
    // An oversized payload makes the underlying `emit` throw; the helper must
    // absorb it (best-effort) rather than break the chat/session seam it rides.
    const huge = { blob: "x".repeat(PLUGIN_MESSAGE_MAX_BYTES + 1) }
    expect(() => emitSystemBusEvent(SystemEvents.THEME_CHANGED, huge)).not.toThrow()
  })
})

describe("SystemEvents", () => {
  it("should have all expected system events", () => {
    expect(SystemEvents.PLUGIN_LOADED).toBeDefined()
    expect(SystemEvents.PLUGIN_ENABLED).toBeDefined()
    expect(SystemEvents.PLUGIN_DISABLED).toBeDefined()
    expect(SystemEvents.APP_READY).toBeDefined()
    expect(SystemEvents.MESSAGE_SENT).toBeDefined()
  })
})

// ── W3.6/W3.7: history redaction, owner-scoped off, reentrancy guard ─────────
describe("MessageBus hardening (W3.6/W3.7)", () => {
  beforeEach(() => {
    resetMessageBus()
  })

  afterEach(() => {
    revokePluginPermissions("viewer")
    revokePluginPermissions("other")
  })

  it("strips other plugins' payloads from a plugin's getHistory view", () => {
    const bus = getMessageBus()
    bus.emitFromPlugin("other", "custom:secret", { token: "s3cr3t" })
    bus.emitFromPlugin("viewer", "custom:own", { mine: true })
    bus.emitFromSystem(SystemEvents.AGENT_COMPLETED, { sessionId: "s1" })

    initializePluginPermissions("viewer", ["events:subscribe"])
    const api = createEventAPI("viewer")
    const history = api.getHistory()

    const otherEvt = history.find((e) => e.type === "custom:secret")
    expect(otherEvt?.payload).toBeUndefined()
    expect(otherEvt?.metadata?.payloadRedacted).toBe(true)

    const ownEvt = history.find((e) => e.type === "custom:own")
    expect(ownEvt?.payload).toEqual({ mine: true })

    // System events are ids-only by design and stay readable.
    const sysEvt = history.find((e) => e.type === SystemEvents.AGENT_COMPLETED)
    expect(sysEvt?.payload).toEqual({ sessionId: "s1" })
  })

  it("off() through the plugin façade only removes the plugin's own subscription", () => {
    const bus = getMessageBus()
    const victimHandler = jest.fn()
    // Another plugin's subscription, created with a known source.
    bus.on("custom:evt", victimHandler, { source: { type: "plugin", id: "other" } })
    const victimId = (
      bus as unknown as { subscriptions: Map<string, { id: string }> }
    ).subscriptions
      .values()
      .next().value!.id

    initializePluginPermissions("viewer", ["events:subscribe"])
    const api = createEventAPI("viewer")
    api.off(victimId) // must be a no-op — viewer doesn't own it

    bus.emitFromSystem("custom:evt", {})
    expect(victimHandler).toHaveBeenCalledTimes(1)

    // The owner CAN remove it through its own façade.
    initializePluginPermissions("other", ["events:subscribe"])
    createEventAPI("other").off(victimId)
    bus.emitFromSystem("custom:evt", {})
    expect(victimHandler).toHaveBeenCalledTimes(1)
  })

  it("bounds re-emitting handlers instead of blowing the stack", () => {
    const bus = getMessageBus()
    let count = 0
    bus.on("custom:ping", () => {
      count++
      if (count < 200) bus.emitFromSystem("custom:ping", {})
    })
    expect(() => bus.emitFromSystem("custom:ping", {})).not.toThrow()
    // The first 16 deliveries run synchronously; the rest defer to microtasks.
    expect(count).toBeGreaterThanOrEqual(16)
  })
})

it("S2 debug event logs retain the sender's Host source", async () => {
  const { loggers } = await import("../core/logger")
  const { captureLogEgressSource } = await import("@cognia/logging/context")
  const seen: unknown[] = []
  const spy = jest.spyOn(loggers.manager, "debug").mockImplementation(() => {
    seen.push(captureLogEgressSource())
  })
  try {
    const bus = new MessageBus({ enableLogging: true })
    await withPluginExecutionContext("s2-bus", { personalEgressBlocked: true }, async () =>
      bus.emitFromPlugin("s2-bus", "private", { private: "value" })
    )
    expect(seen).toContainEqual({ version: 1, runIds: [], blocked: true })
  } finally {
    spy.mockRestore()
  }
})
