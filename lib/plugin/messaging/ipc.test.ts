/**
 * Tests for Plugin IPC
 */

import { getCurrentIpcCallContext } from "./ipc"
import {
  PluginIPC,
  getPluginIPC,
  resetPluginIPC,
  createIPCAPI,
  CircuitOpenError,
  IPCAbortError,
} from "./ipc"
import { TimeoutError } from "@cognia/primitives"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  HOST_BACKGROUND,
  pluginExecutionContext,
  withPluginExecutionContext,
} from "../core/invocation-identity"
import { PLUGIN_MESSAGE_HISTORY_MAX } from "./constants"
import { pluginHasApiPermission } from "@/lib/plugin/api/permission-api"
import catalog from "@/packages/plugin-contract/contract/catalog.json"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { getPermissionGuard } from "../security/permission-guard"
import { PluginServiceRegistry } from "../core/service-registry"

jest.mock("../contracts/diagnostics-store", () => ({
  recordSilentFailure: jest.fn(),
}))

// Default-allow so the existing createIPCAPI round-trip tests keep working;
// the gate tests flip it to false per-call.
jest.mock("@/lib/plugin/api/permission-api", () => ({
  pluginHasApiPermission: jest.fn(() => true),
}))
const mockHasPerm = pluginHasApiPermission as jest.MockedFunction<typeof pluginHasApiPermission>

// Lazy-imported by PluginIPC.tryResumeSuspendedTarget — mock the store +
// manager so the idle-suspend wake path is deterministic.
const mockResumePlugin = jest.fn<Promise<void>, [string, string?]>()
const mockPluginRecords: { value: Record<string, { status: string; manifest?: PluginManifest }> } =
  { value: {} }
jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: { getState: () => ({ plugins: mockPluginRecords.value }) },
}))
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({ resumePlugin: mockResumePlugin }),
}))

beforeEach(() => {
  mockHasPerm.mockReturnValue(true)
})
// eslint-disable-next-line @typescript-eslint/no-require-imports
const diagModule = require("../contracts/diagnostics-store") as {
  recordSilentFailure: jest.Mock
}

describe("PluginIPC", () => {
  it("binds the recipient to the Host-held caller identity through RPC settlement", async () => {
    const bridge = new PluginIPC()
    bridge.expose("target", {
      read: async () => {
        await Promise.resolve()
        return pluginExecutionContext("target")
      },
    })
    const execution = { executionRunId: "service-attempt" }
    await withPluginExecutionContext("caller", execution, async () => {
      await expect(bridge.call("caller", "target", "read")).resolves.toEqual(execution)
    })
    await expect(bridge.call("caller", "target", "read")).resolves.toEqual(HOST_BACKGROUND)
    expect(pluginExecutionContext("target")).toBeUndefined()
  })
  let ipc: PluginIPC

  beforeEach(() => {
    resetPluginIPC()
    ipc = new PluginIPC()
  })

  afterEach(() => {
    ipc.clear()
  })

  describe("Plugin Registration", () => {
    it("should register a plugin", () => {
      ipc.registerPlugin("plugin-a", [])
      expect(ipc.getExposedMethods("plugin-a")).toEqual([])
    })

    it("should unregister a plugin", () => {
      ipc.registerPlugin("plugin-a", [])
      ipc.unregisterPlugin("plugin-a")
      expect(ipc.getExposedMethods("plugin-a")).toEqual([])
    })
  })

  describe("Subscriptions", () => {
    it("should subscribe to a channel", () => {
      const handler = jest.fn()
      const unsubscribe = ipc.subscribe("plugin-a", "test-channel", handler)

      expect(typeof unsubscribe).toBe("function")
    })

    it("should receive messages on subscribed channel", async () => {
      const handler = jest.fn()
      ipc.subscribe("plugin-b", "test-channel", handler)

      await ipc.send("plugin-a", "plugin-b", "test-channel", { data: "test" })

      expect(handler).toHaveBeenCalledWith({ data: "test" }, "plugin-a")
    })

    it("should unsubscribe correctly", async () => {
      const handler = jest.fn()
      const unsubscribe = ipc.subscribe("plugin-b", "test-channel", handler)

      unsubscribe()

      await ipc.send("plugin-a", "plugin-b", "test-channel", { data: "test" })

      expect(handler).not.toHaveBeenCalled()
    })

    it("should filter messages by sender", async () => {
      const handler = jest.fn()
      ipc.subscribe("plugin-b", "test-channel", handler, (senderId) => senderId === "plugin-a")

      await ipc.send("plugin-a", "plugin-b", "test-channel", { data: "from-a" })
      await ipc.send("plugin-c", "plugin-b", "test-channel", { data: "from-c" })

      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledWith({ data: "from-a" }, "plugin-a")
    })
  })

  describe("Broadcasting", () => {
    it("should broadcast to all subscribers except sender", () => {
      const handlerA = jest.fn()
      const handlerB = jest.fn()
      const handlerC = jest.fn()

      ipc.subscribe("plugin-a", "broadcast-channel", handlerA)
      ipc.subscribe("plugin-b", "broadcast-channel", handlerB)
      ipc.subscribe("plugin-c", "broadcast-channel", handlerC)

      ipc.broadcast("plugin-a", "broadcast-channel", { message: "hello" })

      expect(handlerA).not.toHaveBeenCalled()
      expect(handlerB).toHaveBeenCalledWith({ message: "hello" }, "plugin-a")
      expect(handlerC).toHaveBeenCalledWith({ message: "hello" }, "plugin-a")
    })
  })

  describe("RPC (expose/call)", () => {
    it("should expose methods", () => {
      ipc.expose("plugin-a", {
        greet: (name: unknown) => `Hello, ${name}!`,
        add: (a: unknown, b: unknown) => (a as number) + (b as number),
      })

      const methods = ipc.getExposedMethods("plugin-a")
      expect(methods).toContain("greet")
      expect(methods).toContain("add")
    })

    it("should call exposed methods", async () => {
      ipc.expose("plugin-a", {
        greet: (name: unknown) => `Hello, ${name}!`,
      })

      const result = await ipc.call<string>("plugin-b", "plugin-a", "greet", ["World"])
      expect(result).toBe("Hello, World!")
    })

    it("should call async exposed methods", async () => {
      ipc.expose("plugin-a", {
        asyncGreet: async (name: unknown) => {
          return `Hello, ${name}!`
        },
      })

      const result = await ipc.call<string>("plugin-b", "plugin-a", "asyncGreet", ["World"])
      expect(result).toBe("Hello, World!")
    })

    it("should throw error for non-existent method", async () => {
      ipc.expose("plugin-a", {})

      await expect(ipc.call("plugin-b", "plugin-a", "nonExistent")).rejects.toThrow(
        "Method nonExistent not found"
      )
    })

    it("should throw error for non-existent plugin", async () => {
      await expect(ipc.call("plugin-b", "plugin-unknown", "method")).rejects.toThrow(
        "Plugin plugin-unknown has no exposed methods"
      )
    })

    it("should unexpose methods", () => {
      ipc.expose("plugin-a", {
        greet: () => "Hello",
        bye: () => "Goodbye",
      })

      ipc.unexpose("plugin-a", "greet")
      const methods = ipc.getExposedMethods("plugin-a")

      expect(methods).not.toContain("greet")
      expect(methods).toContain("bye")
    })
  })

  describe("RPC schema validation + discovery", () => {
    it("validates args against a declared method schema before invoking the handler", async () => {
      const handler = jest.fn((a: unknown, b: unknown) => (a as number) + (b as number))
      ipc.expose("plugin-a", {
        add: {
          handler,
          schema: {
            description: "Add two numbers",
            args: [{ type: "number" }, { type: "number" }],
          },
        },
      })

      // Valid call passes through.
      await expect(ipc.call("plugin-b", "plugin-a", "add", [2, 3])).resolves.toBe(5)

      // Wrong type is rejected before the handler runs.
      handler.mockClear()
      await expect(ipc.call("plugin-b", "plugin-a", "add", [2, "oops"])).rejects.toThrow(
        /argument 1 expected type "number"/
      )
      expect(handler).not.toHaveBeenCalled()

      // Too few args.
      await expect(ipc.call("plugin-b", "plugin-a", "add", [2])).rejects.toThrow(
        /expected at least 2 argument/
      )
      // Too many args.
      await expect(ipc.call("plugin-b", "plugin-a", "add", [2, 3, 4])).rejects.toThrow(
        /expected at most 2 argument/
      )
    })

    it("treats trailing optional args as omittable", async () => {
      ipc.expose("plugin-a", {
        greet: {
          handler: (name: unknown, suffix: unknown) => `Hi ${name}${suffix ?? ""}`,
          schema: { args: [{ type: "string" }, { type: "string", optional: true }] },
        },
      })

      await expect(ipc.call("plugin-b", "plugin-a", "greet", ["Ada"])).resolves.toBe("Hi Ada")
      await expect(ipc.call("plugin-b", "plugin-a", "greet", ["Ada", "!"])).resolves.toBe("Hi Ada!")
    })

    it("a schema violation never charges the endpoint breaker", async () => {
      ipc.expose("plugin-a", {
        strict: {
          handler: () => "ok",
          schema: { args: [{ type: "string" }] },
        },
      })

      // Six invalid calls — if these counted as failures the breaker would open.
      for (let i = 0; i < 6; i++) {
        await expect(ipc.call("plugin-b", "plugin-a", "strict", [123])).rejects.toThrow(
          /argument 0 expected type "string"/
        )
      }
      // Validation short-circuits before getBreaker(), so no breaker is even
      // instantiated — and certainly not opened.
      expect(ipc.getBreakerState("plugin-a", "strict")).toBeNull()
      // A valid call still works (and now creates a healthy breaker).
      await expect(ipc.call("plugin-b", "plugin-a", "strict", ["hi"])).resolves.toBe("ok")
      expect(ipc.getBreakerState("plugin-a", "strict")).toBe("closed")
    })

    it("describes exposed methods for service discovery without leaking handlers", () => {
      ipc.expose("plugin-a", {
        bare: () => "x",
        documented: {
          handler: () => "y",
          description: "Does a thing",
          schema: { args: [{ type: "string" }] },
        },
      })

      const described = ipc.describeExposedMethods("plugin-a")
      expect(described).toEqual(
        expect.arrayContaining([
          { name: "bare", description: undefined, schema: undefined },
          {
            name: "documented",
            description: "Does a thing",
            schema: { args: [{ type: "string" }] },
          },
        ])
      )
      // No handler field is exposed.
      expect(described.every((m) => !("handler" in m))).toBe(true)
      expect(ipc.describeExposedMethods("plugin-unknown")).toEqual([])
    })
  })

  describe("call() size cap", () => {
    it("rejects args exceeding maxMessageSize before dispatch (no breaker charge)", async () => {
      const small = new PluginIPC({ maxMessageSize: 16 })
      const handler = jest.fn(() => "ok")
      small.expose("plugin-a", { echo: handler })
      await expect(small.call("plugin-b", "plugin-a", "echo", ["x".repeat(64)])).rejects.toThrow(
        /exceeds maximum/
      )
      expect(handler).not.toHaveBeenCalled()
      small.clear()
    })

    it("allows args within maxMessageSize", async () => {
      const small = new PluginIPC({ maxMessageSize: 1024 })
      small.expose("plugin-a", { echo: (s: unknown) => s })
      await expect(small.call("plugin-b", "plugin-a", "echo", ["hi"])).resolves.toBe("hi")
      small.clear()
    })
  })

  describe("idle-suspend wake on call()", () => {
    beforeEach(() => {
      mockResumePlugin.mockReset()
      mockPluginRecords.value = {}
    })

    it.each([HOST_BACKGROUND, { executionRunId: "original-service" }])(
      "pins RPC identity before an asynchronous wake instead of borrowing a later UI invocation: %p",
      async (original) => {
        mockPluginRecords.value = { "plugin-a": { status: "suspended" } }
        let release!: () => void
        let started!: () => void
        const waiting = new Promise<void>((resolve) => {
          release = resolve
        })
        const resumed = new Promise<void>((resolve) => {
          started = resolve
        })
        const seen: unknown[] = []
        mockResumePlugin.mockImplementation(async () => {
          started()
          await waiting
          seen.push(pluginExecutionContext("plugin-a"))
          ipc.expose("plugin-a", {
            read: async () => {
              await Promise.resolve()
              return pluginExecutionContext("plugin-a")
            },
          })
        })
        let pending!: Promise<unknown>
        await withPluginExecutionContext("plugin-b", original, async () => {
          pending = ipc.call("plugin-b", "plugin-a", "read")
          await resumed
        })
        await withPluginExecutionContext(
          "plugin-b",
          { localAuthorization: LOCAL_PERSON_RUN },
          async () => {
            release()
            await expect(pending).resolves.toEqual(original)
          }
        )
        expect(seen).toEqual([original])
        expect(pluginExecutionContext("plugin-a")).toBeUndefined()
      }
    )

    it("resumes a suspended target and retries the lookup once", async () => {
      mockPluginRecords.value = { "plugin-a": { status: "suspended" } }
      // Simulate resumePlugin re-running activate() → re-exposing the method.
      mockResumePlugin.mockImplementation(async () => {
        ipc.expose("plugin-a", { greet: () => "awake" })
      })
      await expect(ipc.call("plugin-b", "plugin-a", "greet")).resolves.toBe("awake")
      expect(mockResumePlugin).toHaveBeenCalledWith("plugin-a", "ipc-call")
    })

    it.each(["timeout", "abort"])(
      "ends with a target that is still waking, and does not run the method (%s, I03)",
      async (how) => {
        mockPluginRecords.value = { "plugin-a": { status: "suspended" } }
        const greet = jest.fn(() => "late")
        let wake!: () => void
        mockResumePlugin.mockImplementation(
          () =>
            new Promise<void>((resolve) => {
              wake = () => {
                ipc.expose("plugin-a", { greet })
                resolve()
              }
            })
        )
        const controller = new AbortController()
        const call = ipc.call(
          "plugin-b",
          "plugin-a",
          "greet",
          [],
          how === "timeout" ? { timeoutMs: 20 } : { signal: controller.signal }
        )
        setTimeout(() => how === "abort" && controller.abort(), 20)
        await expect(call).rejects.toMatchObject({
          name: how === "timeout" ? "TimeoutError" : "AbortError",
        })
        wake()
        await new Promise((resolve) => setTimeout(resolve, 5))
        expect(greet).not.toHaveBeenCalled()
        // The method was never reached, so it is not to blame.
        expect(ipc.getBreakerState("plugin-a", "greet")).toBeNull()
      }
    )

    it("does not resume when the target is not suspended and throws normally", async () => {
      mockPluginRecords.value = { "plugin-a": { status: "enabled" } }
      await expect(ipc.call("plugin-b", "plugin-a", "greet")).rejects.toThrow(
        "Plugin plugin-a has no exposed methods"
      )
      expect(mockResumePlugin).not.toHaveBeenCalled()
    })

    it("still throws if the resume does not re-expose the method", async () => {
      mockPluginRecords.value = { "plugin-a": { status: "suspended" } }
      mockResumePlugin.mockResolvedValue(undefined)
      await expect(ipc.call("plugin-b", "plugin-a", "greet")).rejects.toThrow(
        "Plugin plugin-a has no exposed methods"
      )
      expect(mockResumePlugin).toHaveBeenCalled()
    })
  })

  describe("Message History", () => {
    it("should record message history", async () => {
      await ipc.send("plugin-a", "plugin-b", "channel", { data: 1 })
      await ipc.send("plugin-a", "plugin-b", "channel", { data: 2 })

      const history = ipc.getMessageHistory()
      expect(history.length).toBe(2)
    })

    it("should filter history by channel", async () => {
      await ipc.send("plugin-a", "plugin-b", "channel-1", { data: 1 })
      await ipc.send("plugin-a", "plugin-b", "channel-2", { data: 2 })

      const history = ipc.getMessageHistory({ channel: "channel-1" })
      expect(history.length).toBe(1)
      expect(history[0].channel).toBe("channel-1")
    })

    it("should filter history by plugin", async () => {
      await ipc.send("plugin-a", "plugin-b", "channel", { data: 1 })
      await ipc.send("plugin-c", "plugin-d", "channel", { data: 2 })

      const history = ipc.getMessageHistory({ pluginId: "plugin-a" })
      expect(history.length).toBe(1)
    })
  })

  describe("Stats", () => {
    it("should return correct stats", () => {
      ipc.subscribe("plugin-a", "channel-1", () => {})
      ipc.subscribe("plugin-b", "channel-2", () => {})
      ipc.expose("plugin-a", { method1: () => {} })

      const stats = ipc.getStats()
      expect(stats.totalSubscriptions).toBe(2)
      expect(stats.totalExposedMethods).toBe(1)
    })
  })

  describe("call timeout", () => {
    it("rejects with TimeoutError when the handler outlasts the budget", async () => {
      jest.useFakeTimers()
      try {
        ipc.expose("plugin-a", {
          slow: async () => {
            await new Promise((r) => setTimeout(r, 5000))
            return "late"
          },
        })
        const pending = ipc.call("plugin-b", "plugin-a", "slow", [], { timeoutMs: 100 })
        jest.advanceTimersByTime(100)
        await expect(pending).rejects.toBeInstanceOf(TimeoutError)
      } finally {
        jest.useRealTimers()
      }
    })

    it("resolves normally when the handler beats the budget", async () => {
      ipc.expose("plugin-a", {
        fast: async () => "ok",
      })
      await expect(ipc.call("plugin-b", "plugin-a", "fast", [], { timeoutMs: 1000 })).resolves.toBe(
        "ok"
      )
    })

    it("disables the timer when timeoutMs is non-positive", async () => {
      ipc.expose("plugin-a", {
        echo: (value: unknown) => value,
      })
      await expect(
        ipc.call("plugin-b", "plugin-a", "echo", ["passthrough"], { timeoutMs: 0 })
      ).resolves.toBe("passthrough")
    })
  })

  describe("call AbortSignal", () => {
    it("rejects with IPCAbortError when the signal is already aborted", async () => {
      ipc.expose("plugin-a", { ping: async () => "pong" })
      const controller = new AbortController()
      controller.abort()
      await expect(
        ipc.call("plugin-b", "plugin-a", "ping", [], { signal: controller.signal })
      ).rejects.toBeInstanceOf(IPCAbortError)
    })

    it("rejects mid-flight when the signal fires during the call", async () => {
      let start!: () => void
      let finish!: (result: string) => void
      const started = new Promise<void>((resolve) => {
        start = resolve
      })
      const response = new Promise<string>((resolve) => {
        finish = resolve
      })
      ipc.expose("plugin-a", {
        slow: () => {
          start()
          return response
        },
      })
      const controller = new AbortController()
      const pending = ipc.call("plugin-b", "plugin-a", "slow", [], { signal: controller.signal })
      await started
      controller.abort()
      await expect(pending).rejects.toBeInstanceOf(IPCAbortError)
      finish("late")
    })

    it("does not charge the breaker for caller-aborted calls", async () => {
      ipc.expose("plugin-a", {
        slow: async () => {
          await new Promise((r) => setTimeout(r, 1000))
          return "late"
        },
      })
      const controller = new AbortController()
      controller.abort()
      for (let i = 0; i < 10; i += 1) {
        await ipc
          .call("plugin-b", "plugin-a", "slow", [], { signal: controller.signal })
          .catch(() => {})
      }
      // Breaker should stay closed because aborts don't recordFailure.
      expect(ipc.getBreakerState("plugin-a", "slow")).toBe("closed")
    })
  })

  describe("circuit breaker", () => {
    beforeEach(() => {
      diagModule.recordSilentFailure.mockReset()
    })

    it("trips after enough consecutive failures and short-circuits subsequent calls", async () => {
      // Tighten the breaker so the test stays fast.
      ipc.expose("plugin-a", {
        flaky: async () => {
          throw new Error("provider error")
        },
      })
      // Default config: needs ≥5 events within 30s and ≥50% failure rate.
      // We push 5 failures to flip the breaker.
      for (let i = 0; i < 5; i += 1) {
        await ipc.call("plugin-b", "plugin-a", "flaky").catch(() => {})
      }
      expect(ipc.getBreakerState("plugin-a", "flaky")).toBe("open")
      // Next call short-circuits without invoking the handler.
      await expect(ipc.call("plugin-b", "plugin-a", "flaky")).rejects.toBeInstanceOf(
        CircuitOpenError
      )
    })

    it("emits one recordSilentFailure on the closed→open transition", async () => {
      ipc.expose("plugin-a", {
        flaky: async () => {
          throw new Error("provider error")
        },
      })
      for (let i = 0; i < 5; i += 1) {
        await ipc.call("plugin-b", "plugin-a", "flaky").catch(() => {})
      }
      // The trip itself is one call; subsequent rejections shouldn't
      // re-emit on the same `open` state.
      await ipc.call("plugin-b", "plugin-a", "flaky").catch(() => {})
      await ipc.call("plugin-b", "plugin-a", "flaky").catch(() => {})
      expect(
        diagModule.recordSilentFailure.mock.calls.filter(
          ([, info]) => (info as { site: string }).site === "ipc.circuit-open"
        )
      ).toHaveLength(1)
    })

    it("isolates breakers per (pluginId, methodName)", async () => {
      ipc.expose("plugin-a", {
        flaky: async () => {
          throw new Error("provider error")
        },
        healthy: async () => "ok",
      })
      for (let i = 0; i < 5; i += 1) {
        await ipc.call("plugin-b", "plugin-a", "flaky").catch(() => {})
      }
      expect(ipc.getBreakerState("plugin-a", "flaky")).toBe("open")
      // Healthy endpoint untouched.
      await expect(ipc.call("plugin-b", "plugin-a", "healthy")).resolves.toBe("ok")
      expect(ipc.getBreakerState("plugin-a", "healthy")).toBe("closed")
    })
  })

  describe("Message History (unified cap)", () => {
    it("defaults history cap to PLUGIN_MESSAGE_HISTORY_MAX", async () => {
      // Push more than the legacy 100-item cap and confirm history retains 101.
      for (let i = 0; i < 101; i += 1) {
        await ipc.send("plugin-a", "plugin-b", "channel", { data: i })
      }
      const history = ipc.getMessageHistory()
      expect(history.length).toBe(101)
      expect(PLUGIN_MESSAGE_HISTORY_MAX).toBeGreaterThanOrEqual(500)
    })

    it("honours an explicit per-instance maxHistory override", async () => {
      const tinyIpc = new PluginIPC({ maxHistory: 3 })
      try {
        for (let i = 0; i < 10; i += 1) {
          await tinyIpc.send("plugin-a", "plugin-b", "channel", { data: i })
        }
        expect(tinyIpc.getMessageHistory().length).toBe(3)
      } finally {
        tinyIpc.clear()
      }
    })
  })
})

describe("createIPCAPI", () => {
  beforeEach(() => {
    resetPluginIPC()
  })

  it("should create an IPC API for a plugin", () => {
    const api = createIPCAPI("my-plugin")

    expect(api.send).toBeDefined()
    expect(api.broadcast).toBeDefined()
    expect(api.on).toBeDefined()
    expect(api.expose).toBeDefined()
    expect(api.call).toBeDefined()
    expect(api.getExposedMethods).toBeDefined()
    expect(api.describeExposedMethods).toBeDefined()
  })

  it("gates service discovery (describeExposedMethods) behind ipc:call (W3.5)", () => {
    getPluginIPC().expose("plugin-b", {
      ping: { handler: () => "pong", description: "health check" },
    })
    mockHasPerm.mockReturnValue(false)
    const api = createIPCAPI("plugin-a")
    expect(() => api.describeExposedMethods("plugin-b")).toThrow(/ipc:call/)

    mockHasPerm.mockReturnValue(true)
    const described = api.describeExposedMethods("plugin-b")
    expect(described).toEqual([{ name: "ping", description: "health check", schema: undefined }])
  })

  it("should send messages using the API", async () => {
    const api = createIPCAPI("plugin-a")
    const ipc = getPluginIPC()
    const handler = jest.fn()

    ipc.subscribe("plugin-b", "test", handler)
    await api.send("plugin-b", "test", { hello: "world" })

    expect(handler).toHaveBeenCalledWith({ hello: "world" }, "plugin-a")
  })

  describe("permission gate", () => {
    it.each([
      ["send", "ipc:call"],
      ["broadcast", "ipc:call"],
      ["call", "ipc:call"],
      ["describeExposedMethods", "ipc:call"],
      ["getExposedMethods", "ipc:call"],
      ["expose", "ipc:expose"],
      ["on", null],
    ] as const)(
      "keeps catalog permissions aligned with the %s runtime gate",
      async (method, permission) => {
        const contract = catalog.apiNamespaces
          .find((namespace) => namespace.id === "events")
          ?.methods.find((entry) => entry.id === `events.ipc.${method}`)
        expect(contract?.requiredPermissions).toEqual(permission ? [permission] : [])

        getPluginIPC().expose("plugin-b", { ping: () => "pong" })
        getPluginIPC().exposeStream("plugin-b", {
          pingStream: async function* () {
            yield "pong"
          },
        })
        const api = createIPCAPI("plugin-a")
        const invoke: Record<keyof typeof api, () => unknown> = {
          send: () => api.send("plugin-b", "test", {}),
          broadcast: () => api.broadcast("test", {}),
          call: () => api.call("plugin-b", "ping"),
          describeExposedMethods: () => api.describeExposedMethods("plugin-b"),
          getExposedMethods: () => api.getExposedMethods("plugin-b"),
          expose: () => api.expose({ ping: () => "pong" }),
          exposeStream: () =>
            api.exposeStream({
              pingStream: async function* () {
                yield "pong"
              },
            }),
          callStream: () => api.callStream("plugin-b", "pingStream"),
          on: () => api.on("test", jest.fn()),
        }

        mockHasPerm.mockClear()
        mockHasPerm.mockReturnValue(false)
        const denied = Promise.resolve().then(invoke[method])
        if (permission) {
          await expect(denied).rejects.toThrow(permission)
          expect(mockHasPerm).toHaveBeenCalledWith("plugin-a", permission)
        } else {
          await denied
          expect(mockHasPerm).not.toHaveBeenCalled()
        }

        mockHasPerm.mockImplementation((_id, requested) => requested === permission)
        await Promise.resolve().then(invoke[method])
      }
    )

    it("rejects call/send/broadcast without ipc:call", async () => {
      mockHasPerm.mockImplementation((_id, perm) => perm !== "ipc:call")
      const api = createIPCAPI("plugin-a")

      await expect(api.call("plugin-b", "m")).rejects.toThrow(/ipc:call/)
      await expect(api.send("plugin-b", "c", {})).rejects.toThrow(/ipc:call/)
      expect(() => api.broadcast("c", {})).toThrow(/ipc:call/)
    })

    it("rejects expose without ipc:expose", () => {
      mockHasPerm.mockImplementation((_id, perm) => perm !== "ipc:expose")
      const api = createIPCAPI("plugin-a")
      expect(() => api.expose({ ping: () => "pong" })).toThrow(/ipc:expose/)
    })

    it("allows the call once ipc:call is granted", async () => {
      mockHasPerm.mockReturnValue(true)
      const exposer = createIPCAPI("plugin-b")
      exposer.expose({ add: (a, b) => (a as number) + (b as number) })

      const caller = createIPCAPI("plugin-a")
      await expect(caller.call<number>("plugin-b", "add", [2, 3])).resolves.toBe(5)
    })

    it("leaves on() ungated but gates enumeration behind ipc:call (W3.5)", () => {
      mockHasPerm.mockReturnValue(false)
      const api = createIPCAPI("plugin-a")
      expect(() => api.on("c", () => {})).not.toThrow()
      expect(() => api.getExposedMethods("plugin-b")).toThrow(/ipc:call/)
    })
  })
})

describe("Singleton", () => {
  it("should return the same instance", () => {
    resetPluginIPC()
    const instance1 = getPluginIPC()
    const instance2 = getPluginIPC()
    expect(instance1).toBe(instance2)
  })

  it("should reset the singleton", () => {
    const instance1 = getPluginIPC()
    resetPluginIPC()
    const instance2 = getPluginIPC()
    expect(instance1).not.toBe(instance2)
  })
})

describe("createIPCAPI new options", () => {
  beforeEach(() => {
    resetPluginIPC()
  })

  it("forwards args + options to the underlying PluginIPC.call", async () => {
    const api = createIPCAPI("plugin-a")
    const ipc = getPluginIPC()
    ipc.expose("plugin-b", { add: (a: unknown, b: unknown) => (a as number) + (b as number) })

    const result = await api.call<number>("plugin-b", "add", [2, 3])
    expect(result).toBe(5)
  })

  it("forwards AbortSignal through the API wrapper", async () => {
    const api = createIPCAPI("plugin-a")
    const ipc = getPluginIPC()
    ipc.expose("plugin-b", {
      slow: async () => {
        await new Promise((r) => setTimeout(r, 1000))
      },
    })
    const controller = new AbortController()
    controller.abort()
    await expect(api.call("plugin-b", "slow", [], { signal: controller.signal })).rejects.toThrow(
      /aborted/i
    )
  })
})

// ── W3.5/W3.6: target-side ACL, scoped broadcast, owned channels ─────────────
describe("IPC hardening (W3.5/W3.6)", () => {
  let ipc: PluginIPC

  beforeEach(() => {
    resetPluginIPC()
    ipc = getPluginIPC()
    mockHasPerm.mockReturnValue(true)
  })

  it("enforces the exposer's allowedCallers on call()", async () => {
    ipc.expose("provider", {
      secret: { handler: () => 42, allowedCallers: ["friend"] },
    })
    await expect(ipc.call("friend", "provider", "secret")).resolves.toBe(42)
    await expect(ipc.call("stranger", "provider", "secret")).rejects.toThrow(
      /does not allow calls from "stranger"/
    )
    // The owner can always call itself.
    await expect(ipc.call("provider", "provider", "secret")).resolves.toBe(42)
  })

  it("filters enumeration to methods the caller may invoke", () => {
    ipc.expose("provider", {
      open: () => 1,
      restricted: { handler: () => 2, allowedCallers: ["friend"] },
    })
    expect(ipc.getExposedMethods("provider", "friend")).toEqual(["open", "restricted"])
    expect(ipc.getExposedMethods("provider", "stranger")).toEqual(["open"])
    expect(ipc.describeExposedMethods("provider", "stranger").map((m) => m.name)).toEqual(["open"])
  })

  it("restricts broadcast delivery to the `to` allowlist", () => {
    const friend = jest.fn()
    const eavesdropper = jest.fn()
    ipc.subscribe("friend", "news", friend)
    ipc.subscribe("eavesdropper", "news", eavesdropper)

    ipc.broadcast("sender", "news", { x: 1 }, { to: ["friend"] })
    expect(friend).toHaveBeenCalledWith({ x: 1 }, "sender")
    expect(eavesdropper).not.toHaveBeenCalled()

    ipc.broadcast("sender", "news", { x: 2 })
    expect(eavesdropper).toHaveBeenCalledWith({ x: 2 }, "sender")
  })

  it("blocks publishing on another registered plugin's owned channel", () => {
    ipc.registerPlugin("owner")
    expect(() => ipc.broadcast("intruder", "owner:events", {})).toThrow(/owned by plugin "owner"/)
    // The owner itself and non-plugin prefixes stay allowed.
    expect(() => ipc.broadcast("owner", "owner:events", {})).not.toThrow()
    expect(() => ipc.broadcast("intruder", "weather:today", {})).not.toThrow()
  })

  it("evicts a plugin's breakers on unregisterPlugin (W3.7)", async () => {
    ipc.expose("flaky", {
      boom: () => {
        throw new Error("boom")
      },
    })
    await expect(ipc.call("caller", "flaky", "boom")).rejects.toThrow()
    expect(ipc.getBreakerState("flaky", "boom")).not.toBeNull()
    ipc.unregisterPlugin("flaky")
    expect(ipc.getBreakerState("flaky", "boom")).toBeNull()
  })

  it("gates the idle-target force-wake behind the caller's ipc:call", async () => {
    // Registered plugin without ipc:call must not trigger the wake path —
    // the lookup just fails with the normal error.
    ipc.registerPlugin("powerless")
    mockHasPerm.mockReturnValue(false)
    await expect(ipc.call("powerless", "sleeping-target", "m")).rejects.toThrow(
      /no exposed methods/
    )
  })
})

describe("declarative library RPC", () => {
  let ipc: PluginIPC
  let manifest: PluginManifest
  let handler: jest.Mock
  beforeEach(() => {
    resetPluginIPC()
    ipc = getPluginIPC()
    mockResumePlugin.mockReset()
    const objectSchema = {
      type: "object",
      properties: { x: { type: "number" } },
      required: ["x"],
      additionalProperties: false,
    }
    manifest = {
      id: "library",
      name: "Library",
      description: "Library fixture",
      capabilities: ["library"],
      type: "frontend",
      version: "1.2.0",
      permissions: ["ipc:expose", "filesystem:read"],
      library: {
        rpc: {
          increment: {
            description: "Increment a value",
            risk: "read",
            requiredPermissions: ["filesystem:read"],
            inputSchema: { type: "array", items: [objectSchema], minItems: 1, maxItems: 1 },
            outputSchema: objectSchema,
          },
        },
      },
    } as PluginManifest
    mockPluginRecords.value = {
      library: { manifest, status: "enabled" },
      consumer: {
        manifest: {
          id: "consumer",
          name: "Consumer",
          version: "1.0.0",
          description: "Consumer fixture",
          capabilities: [],
          type: "frontend",
          dependencies: { library: "^1.0.0" },
        } as PluginManifest,
        status: "loaded",
      },
      stranger: {
        manifest: { id: "stranger", type: "frontend" } as PluginManifest,
        status: "enabled",
      },
    }
    getPermissionGuard().registerPlugin("library", manifest.permissions!)
    getPermissionGuard().registerPlugin("consumer", ["ipc:call", "filesystem:read"])
    getPermissionGuard().registerPlugin("stranger", ["ipc:call", "filesystem:read"])
    ipc.registerPlugin("library", manifest.permissions, manifest)
    handler = jest.fn((value: unknown) => ({ x: (value as { x: number }).x + 1 }))
    ipc.expose("library", { increment: { handler, allowedCallers: ["stranger"] } })
    ipc.completeLibraryActivation("library")
  })

  it("discovers both RPC modes via only the selected service and rechecks grants", () => {
    const serviceRegistry = new PluginServiceRegistry()
    const serviceId = "workspace.backend"
    const serviceRealm = { realmId: "session:s", projectId: "p" } as const
    const access = { serviceRegistry, serviceId, serviceRealm }
    mockPluginRecords.value.stranger.manifest!.optionalServices = { [serviceId]: "^1.0.0" }
    serviceRegistry.beginProvider("library", 2, { [serviceId]: "1.2.0" }, "project:p")
    serviceRegistry.publishProvider("library", 2)
    ipc.exposeStream("library", {
      increment: async function* () {
        yield { x: 2 }
      },
    })
    const describe = () => ipc.describeExposedMethods("library", "stranger", access)
    expect(ipc.describeExposedMethods("library", "stranger")).toEqual([])
    expect(describe()).toMatchObject([
      { name: "increment", library: { risk: "read", version: "1.2.0" } },
      { name: "increment", streaming: true, library: { outputSchema: { type: "object" } } },
    ])
    expect(handler).not.toHaveBeenCalled()
    getPermissionGuard().revoke("stranger", "filesystem:read")
    expect(describe()).toEqual([])
  })

  it("reports unavailable for a missing optional library without dispatching ordinary IPC", async () => {
    mockPluginRecords.value.consumer.manifest!.optionalDependencies = { absent: "*" }
    await expect(
      ipc.call("consumer", "absent", "ping", [], {}, { allowOptional: true })
    ).rejects.toMatchObject({ code: "unavailable" })
    const handler = jest.fn()
    ipc.expose("absent", { ping: handler })
    await expect(
      ipc.call("consumer", "absent", "ping", [], {}, { allowOptional: true })
    ).rejects.toMatchObject({ code: "unavailable" })
    expect(handler).not.toHaveBeenCalled()
    await expect(ipc.call("consumer", "absent", "ping")).resolves.toBeUndefined()
  })

  it("admits a stream-only library and audits failures and completion without retaining chunks", async () => {
    ipc.registerPlugin("library", manifest.permissions, manifest)
    ipc.exposeStream("library", {
      increment: async function* () {
        yield { x: 2 }
      },
    })
    expect(ipc.getExposedMethods("library", "consumer")).toEqual([])
    ipc.completeLibraryActivation("library")
    expect(ipc.getExposedMethods("library", "stranger")).toEqual([])
    expect(ipc.describeExposedMethods("library", "consumer")).toMatchObject([
      { name: "increment", streaming: true, library: { risk: "read" } },
    ])
    const read = () =>
      ipc.callStream("consumer", "library", "increment", [{ x: 1 }])[Symbol.asyncIterator]()
    const iter = read()
    await expect(iter.next()).resolves.toMatchObject({ value: { x: 2 } })
    expect(ipc.getLibraryCallHistory()).toEqual([])
    await expect(iter.next()).resolves.toMatchObject({ done: true })
    ipc.exposeStream("library", {
      increment: async function* () {
        yield { x: "private" }
      },
    })
    await expect(read().next()).rejects.toThrow("schema violation")
    expect(ipc.getLibraryCallHistory()).toMatchObject([
      { method: "increment", outcome: "success", streaming: true },
      { method: "increment", outcome: "failure", streaming: true },
    ])
    expect(JSON.stringify(ipc.getLibraryCallHistory())).not.toContain("private")
  })

  it("rejects late chunks from a replaced stream", async () => {
    const stream = async function* () {
      yield { x: 1 }
      yield { x: 2 }
    }
    ipc.exposeStream("library", { increment: stream })
    const iter = ipc
      .callStream("consumer", "library", "increment", [{ x: 1 }])
      [Symbol.asyncIterator]()
    await iter.next()
    ipc.exposeStream("library", { increment: stream })
    await expect(iter.next()).rejects.toThrow(/unavailable/)
  })

  it("records a clean consumer return as a successful stream", async () => {
    ipc.exposeStream("library", {
      increment: async function* () {
        yield { x: 2 }
        yield { x: 3 }
      },
    })
    const iter = ipc
      .callStream("consumer", "library", "increment", [{ x: 1 }])
      [Symbol.asyncIterator]()
    await iter.next()
    await iter.return?.()
    expect(ipc.getLibraryCallHistory()).toMatchObject([{ outcome: "success", streaming: true }])
  })

  it("derives eligibility from dependencies rather than handwritten allowedCallers", async () => {
    await expect(ipc.call("consumer", "library", "increment", [{ x: 1 }])).resolves.toEqual({
      x: 2,
    })
    await expect(ipc.call("stranger", "library", "increment", [{ x: 1 }])).rejects.toThrow(
      "dependency"
    )
    expect(handler).toHaveBeenCalledTimes(1)
    expect(ipc.getExposedMethods("library", "stranger")).toEqual([])
    expect(ipc.describeExposedMethods("library", "consumer")[0].library?.risk).toBe("read")
  })

  it("rejects schema-invalid or non-JSON arguments before dispatch and the breaker", async () => {
    await expect(ipc.call("consumer", "library", "increment", [{ x: "1" }])).rejects.toThrow(
      "validation"
    )
    await expect(ipc.call("consumer", "library", "increment", [() => 1])).rejects.toThrow()
    expect(handler).not.toHaveBeenCalled()
    expect(ipc.getBreakerState("library", "increment")).toBeNull()
  })

  it("copies both directions and isolates discovery metadata", async () => {
    const input = { x: 1 }
    const returned = { x: 2 }
    handler.mockImplementation((value) => {
      value.x = 5
      return returned
    })
    const described = ipc.describeExposedMethods("library", "consumer")[0].library!
    described.outputSchema = { type: "string" }
    described.requiredPermissions.length = 0
    const result = await ipc.call<{ x: number }>("consumer", "library", "increment", [input])
    expect(input).toEqual({ x: 1 })
    expect(result).toEqual(returned)
    expect(result).not.toBe(returned)
    expect(
      ipc.describeExposedMethods("library", "consumer")[0].library?.requiredPermissions
    ).toEqual(["filesystem:read"])
  })

  it("validates provider outputs and bounds their size", async () => {
    handler.mockReturnValue({ x: "wrong" })
    await expect(ipc.call("consumer", "library", "increment", [{ x: 1 }])).rejects.toThrow(
      "output schema"
    )
    expect(ipc.getBreakerState("library", "increment")).not.toBeNull()
    handler.mockReturnValue({ x: 2, text: "x".repeat(1024 * 1024) })
    await expect(ipc.call("consumer", "library", "increment", [{ x: 1 }])).rejects.toThrow()
  })

  it("refuses incomplete activation and adapts declared Python handlers", async () => {
    ipc.registerPlugin("library", manifest.permissions, manifest)
    expect(() => ipc.completeLibraryActivation("library")).toThrow("was not exposed")
    manifest.library!.rpc!.increment.handler = "increment_python"
    ipc.registerPlugin("library", manifest.permissions, manifest)
    const python = jest.fn(async () => ({ x: 8 }))
    ipc.completeLibraryActivation("library", python)
    await expect(ipc.call("consumer", "library", "increment", [{ x: 1 }])).resolves.toEqual({
      x: 8,
    })
    expect(python).toHaveBeenCalledWith("increment_python", [{ x: 1 }])
  })

  it("requires provider and caller permissions independently", async () => {
    getPermissionGuard().revoke("library", "filesystem:read")
    await expect(ipc.call("consumer", "library", "increment", [{ x: 1 }])).rejects.toThrow()
    expect(ipc.getExposedMethods("library", "consumer")).toEqual([])
    expect(handler).not.toHaveBeenCalled()
  })

  it("does not wake a library for an undeclared consumer", async () => {
    ipc.unexpose("library")
    mockPluginRecords.value.library.status = "suspended"
    await expect(ipc.call("stranger", "library", "increment", [{ x: 1 }])).rejects.toThrow(
      "dependency"
    )
    expect(mockResumePlugin).not.toHaveBeenCalled()
  })

  it("wakes an eligible library and uses the complete resumed contract", async () => {
    ipc.unexpose("library")
    mockPluginRecords.value.library.status = "suspended"
    mockResumePlugin.mockImplementation(async () => {
      // The real manager hydrates a new manifest object during resume.
      manifest = { ...manifest, library: JSON.parse(JSON.stringify(manifest.library)) }
      mockPluginRecords.value.library.manifest = manifest
      ipc.registerPlugin("library", manifest.permissions, manifest)
      ipc.expose("library", { increment: handler })
      ipc.completeLibraryActivation("library")
      mockPluginRecords.value.library.status = "enabled"
    })
    await expect(ipc.call("consumer", "library", "increment", [{ x: 1 }])).resolves.toEqual({
      x: 2,
    })
    expect(mockResumePlugin).toHaveBeenCalledTimes(1)
  })

  it("does not accept a changed contract or caller during wake-up", async () => {
    ipc.unexpose("library")
    mockPluginRecords.value.library.status = "suspended"
    mockResumePlugin.mockImplementation(async () => {
      manifest = JSON.parse(JSON.stringify(manifest)) as PluginManifest
      manifest.library!.rpc!.increment.outputSchema = { type: "string" }
      mockPluginRecords.value.library.manifest = manifest
      ipc.registerPlugin("library", manifest.permissions, manifest)
      ipc.expose("library", { increment: handler })
      ipc.completeLibraryActivation("library")
      mockPluginRecords.value.library.status = "enabled"
    })
    await expect(ipc.call("consumer", "library", "increment", [{ x: 1 }])).rejects.toThrow(
      "changed during wake-up"
    )
    expect(handler).not.toHaveBeenCalled()
  })

  it("rejects a late result after provider teardown", async () => {
    let resolve!: (value: unknown) => void
    handler.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    const pending = ipc.call("consumer", "library", "increment", [{ x: 1 }])
    while (!handler.mock.calls.length) await Promise.resolve()
    ipc.unexpose("library")
    resolve({ x: 2 })
    await expect(pending).rejects.toThrow("unavailable")
    expect(ipc.getLibraryCallHistory()[0]).toMatchObject({ version: "1.2.0", outcome: "failure" })
  })

  it("rejects calls through an expired consumer context", async () => {
    const controller = new AbortController()
    const api = createIPCAPI("consumer", controller.signal)
    controller.abort()
    await expect(api.call("library", "increment", [{ x: 1 }])).rejects.toThrow("disposed")
    expect(handler).not.toHaveBeenCalled()
  })

  it("audits identity and risk without retaining payloads", async () => {
    await ipc.call("consumer", "library", "increment", [{ x: 4 }])
    const audit = ipc.getLibraryCallHistory()
    expect(audit).toEqual([
      expect.objectContaining({
        callerId: "consumer",
        providerId: "library",
        method: "increment",
        risk: "read",
        outcome: "success",
      }),
    ])
    expect(audit[0]).not.toHaveProperty("args")
    expect(audit[0]).not.toHaveProperty("result")
    audit[0].outcome = "failure"
    expect(ipc.getLibraryCallHistory()[0].outcome).toBe("success")
    ipc.clear()
    expect(ipc.getLibraryCallHistory()).toEqual([])
  })
})

it("S2 IPC debug logs retain the caller's Host source", async () => {
  const { loggers } = await import("../core/logger")
  const { captureLogEgressSource } = await import("@cognia/logging/context")
  const seen: unknown[] = []
  const spy = jest.spyOn(loggers.manager, "debug").mockImplementation(() => {
    seen.push(captureLogEgressSource())
  })
  try {
    const ipc = new PluginIPC({ enableLogging: true })
    await withPluginExecutionContext("s2-ipc", { personalEgressBlocked: true }, async () =>
      ipc.send("s2-ipc", "target", "private", { private: "value" })
    )
    expect(seen).toContainEqual({ version: 1, runIds: [], blocked: true })
  } finally {
    spy.mockRestore()
  }
})

it("R11 IPC subscriber tags its synchronous filter contract", async () => {
  const { bindPluginCallbacks } = await import("@/lib/plugin/core/invocation-identity")
  const { configurePersonalDispatchFence } = await import("@/lib/execution/personal-operation")
  const restore = configurePersonalDispatchFence(() => undefined)
  const guard = jest.fn(() => true)
  try {
    const ipc = new PluginIPC()
    ipc.subscribe("r11", "topic", () => undefined, guard)
    expect(bindPluginCallbacks("r11", guard, () => ({ executionRunId: "r11-cold" }))()).toBe(false)
    expect(guard).not.toHaveBeenCalled()
    ipc.clear()
  } finally {
    restore()
  }
})

describe("IPC call context forwarding and streaming RPC (G04)", () => {
  it("aborts the handler signal on timeout without aborting the caller", async () => {
    const ipc = new PluginIPC()
    const parent = new AbortController()
    let observed: AbortSignal | undefined
    ipc.expose("provider", {
      slow: {
        withContext: true,
        handler: (args, ctx) => {
          expect(args).toEqual(["input"])
          observed = ctx.signal
          return new Promise(() => {})
        },
      },
    })
    await expect(
      ipc.call("caller", "provider", "slow", ["input"], { timeoutMs: 10, signal: parent.signal })
    ).rejects.toBeInstanceOf(TimeoutError)
    expect(observed?.aborted).toBe(true)
    expect(parent.signal.aborted).toBe(false)
  })

  it("preserves a replacement when disposing a stream and filters discovery by caller", async () => {
    const ipc = new PluginIPC()
    const stream = {
      watch: {
        allowedCallers: ["caller"],
        handler: async function* () {
          yield "new"
        },
      },
    }
    const off = ipc.exposeStream("provider", stream)
    ipc.exposeStream("provider", stream)
    off()
    expect(ipc.getExposedMethods("provider", "stranger")).toEqual([])
    expect(ipc.getExposedMethods("provider", "caller")).toEqual(["watch"])
    expect(ipc.getAllExposedMethods().get("provider")).toEqual(["watch"])
    const iter = ipc.callStream("caller", "provider", "watch")[Symbol.asyncIterator]()
    await expect(iter.next()).resolves.toMatchObject({ value: "new" })
    await iter.return?.()
  })

  it("includes iterator cleanup in the stream deadline", async () => {
    const ipc = new PluginIPC()
    ipc.exposeStream("provider", {
      hang: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: false, value: 1 }),
          return: () => new Promise<IteratorResult<number>>(() => {}),
        }),
      }),
    })
    const iter = ipc
      .callStream("caller", "provider", "hang", [], { timeoutMs: 20 })
      [Symbol.asyncIterator]()
    await iter.next()
    await expect(iter.return?.()).rejects.toBeInstanceOf(TimeoutError)
  }, 1000)

  it.each(["timeout", "abort"])(
    "closes, once, a stream that is opened after its caller left (%s, I04)",
    async (how) => {
      const ipc = new PluginIPC()
      const close = jest.fn(async () => ({ done: true as const, value: undefined }))
      const next = jest.fn(async () => ({ done: false as const, value: 1 }))
      ipc.exposeStream("provider", {
        slow: async () => {
          await new Promise((resolve) => setTimeout(resolve, 40))
          return { [Symbol.asyncIterator]: () => ({ next, return: close }) }
        },
      })
      const controller = new AbortController()
      const options = how === "timeout" ? { timeoutMs: 10 } : { signal: controller.signal }
      const stream = ipc.callStream("caller", "provider", "slow", [], options)
      setTimeout(() => how === "abort" && controller.abort(), 10)
      await expect(stream[Symbol.asyncIterator]().next()).rejects.toMatchObject({
        name: how === "timeout" ? "TimeoutError" : "AbortError",
      })
      expect(close).not.toHaveBeenCalled()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(close).toHaveBeenCalledTimes(1)
      expect(next).not.toHaveBeenCalled()
    }
  )

  it("exposes callerId and AbortSignal via getCurrentIpcCallContext during call()", async () => {
    const ipc = new PluginIPC()
    ipc.registerPlugin("provider", ["ipc:expose"])
    ipc.registerPlugin("caller", ["ipc:call"])
    let observed: { callerId: string; aborted?: boolean } | undefined
    ipc.expose("provider", {
      inspect: () => {
        const ctx = getCurrentIpcCallContext()
        observed = { callerId: ctx?.callerId ?? "", aborted: ctx?.signal?.aborted }
        return "ok"
      },
    })
    const controller = new AbortController()
    await expect(
      ipc.call("caller", "provider", "inspect", [], { signal: controller.signal })
    ).resolves.toBe("ok")
    expect(observed).toEqual({ callerId: "caller", aborted: false })
  })

  it("streams bounded chunks and forwards AbortSignal to provider via exposeStream/callStream", async () => {
    const ipc = new PluginIPC()
    ipc.registerPlugin("provider", ["ipc:expose"])
    ipc.registerPlugin("caller", ["ipc:call"])
    let seenAborted = false
    const dispose = ipc.exposeStream("provider", {
      count: async function* (args, ctx) {
        const limit = Number(args[0] ?? 3)
        for (let i = 1; i <= limit; i++) {
          if (ctx.signal?.aborted) {
            seenAborted = true
            return
          }
          yield { step: i, caller: ctx.callerId }
        }
      },
    })

    const received: Array<{ step: number; caller: string }> = []
    for await (const chunk of ipc.callStream<{ step: number; caller: string }>(
      "caller",
      "provider",
      "count",
      [3]
    )) {
      received.push(chunk)
    }
    expect(received).toEqual([
      { step: 1, caller: "caller" },
      { step: 2, caller: "caller" },
      { step: 3, caller: "caller" },
    ])
    expect(seenAborted).toBe(false)

    dispose()
    const iter = ipc.callStream("caller", "provider", "count", [1])[Symbol.asyncIterator]()
    await expect(iter.next()).rejects.toThrow("not found")
  })

  it("interrupts a stalled stream iterator on timeoutMs and on external AbortSignal", async () => {
    const ipc = new PluginIPC()
    ipc.registerPlugin("provider", ["ipc:expose"])
    ipc.registerPlugin("caller", ["ipc:call"])
    ipc.exposeStream("provider", {
      hang: async function* () {
        yield "first"
        await new Promise(() => {})
      },
    })

    // 1. Timeout interrupts stalled iterator.next()
    const iterTimeout = ipc
      .callStream<string>("caller", "provider", "hang", [], { timeoutMs: 25 })
      [Symbol.asyncIterator]()
    await expect(iterTimeout.next()).resolves.toEqual({ value: "first", done: false })
    await expect(iterTimeout.next()).rejects.toThrow(/timed out/i)

    // 2. External AbortSignal interrupts stalled iterator.next() with IPCAbortError
    const ac = new AbortController()
    const iterAbort = ipc
      .callStream<string>("caller", "provider", "hang", [], { timeoutMs: 5000, signal: ac.signal })
      [Symbol.asyncIterator]()
    await expect(iterAbort.next()).resolves.toEqual({ value: "first", done: false })
    const pendingNext = iterAbort.next()
    ac.abort()
    await expect(pendingNext).rejects.toMatchObject({ name: "AbortError" })
  })

  it("handles undefined payloads in send without throwing Buffer.byteLength TypeError in Node", async () => {
    const ipc = new PluginIPC()
    ipc.registerPlugin("sender", [])
    ipc.registerPlugin("receiver", [])
    const received: unknown[] = []
    ipc.subscribe("receiver", "ch", (data) => received.push(data))
    await expect(ipc.send("sender", "receiver", "ch", undefined)).resolves.toBeUndefined()
    expect(received).toEqual([undefined])
  })
})
