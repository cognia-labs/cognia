import { manifestSlashCommands } from "./manifest"
import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"
import {
  pluginExecutionContext,
  withHostCommandExecution,
  withPluginExecutionContext,
} from "@/lib/plugin/core/invocation-identity"
import {
  registerSlashCommand,
  unregisterSlashCommand,
  unregisterCommandsByPlugin,
  getSlashCommand,
  listSlashCommands,
  listRoutablePluginCommands,
  listCommandsByPlugin,
  dispatchSlashCommand,
  bindLazySlashCommands,
  seedBuiltinSlashCommands,
  subscribeSlashCommands,
  getSlashCommandsVersion,
  slashCommandCredentialContext,
  withDirectSlashInvocation,
  __resetSlashCommandsForTesting,
} from "./registry"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  getPluginPointDiagnostics,
  __resetDiagnosticsStoreForTesting,
} from "@/lib/plugin/contracts/diagnostics-store"

const mockActivate = jest.fn()
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({ handleActivationEvent: mockActivate }),
}))

afterEach(() => {
  mockActivate.mockReset()
  __resetSlashCommandsForTesting()
  __resetDiagnosticsStoreForTesting()
})

it("rejects selection dispatch to a slash command owned by a different plugin", async () => {
  const handler = jest.fn()
  registerSlashCommand({
    id: "other-plugin",
    name: "Other",
    pluginId: "other",
    source: "plugin",
    handler,
  })
  await expect(
    dispatchSlashCommand("/other-plugin", {}, { pluginId: "selection-owner" })
  ).rejects.toThrow("action owner")
  expect(handler).not.toHaveBeenCalled()
})

it("backgrounds runless Host slash dispatch instead of using the owner exception", async () => {
  registerSlashCommand({
    id: "bound-background",
    name: "Bound",
    pluginId: "bound-background",
    source: "plugin",
    handler: async () => {
      await Promise.resolve()
      expect(pluginExecutionContext("bound-background")).toEqual({ executionRunId: "" })
      return {}
    },
  })
  await dispatchSlashCommand("/bound-background")
  expect(pluginExecutionContext("bound-background")).toBeUndefined()
})

describe("subscribeSlashCommands", () => {
  it("notifies subscribers and bumps the version on register / unregister", () => {
    const cb = jest.fn()
    const unsub = subscribeSlashCommands(cb)
    const before = getSlashCommandsVersion()
    registerSlashCommand({ id: "p.one", name: "One", handler: () => ({}), source: "plugin" })
    expect(cb).toHaveBeenCalledTimes(1)
    expect(getSlashCommandsVersion()).toBeGreaterThan(before)
    unregisterSlashCommand("p.one")
    expect(cb).toHaveBeenCalledTimes(2)
    unsub()
    registerSlashCommand({ id: "p.two", name: "Two", handler: () => ({}), source: "plugin" })
    // No further calls after unsubscribe.
    expect(cb).toHaveBeenCalledTimes(2)
  })

  it("bumps the version once for a bulk plugin unregister", () => {
    registerSlashCommand({
      id: "px.a",
      name: "A",
      handler: () => ({}),
      source: "plugin",
      pluginId: "px",
    })
    registerSlashCommand({
      id: "px.b",
      name: "B",
      handler: () => ({}),
      source: "plugin",
      pluginId: "px",
    })
    const cb = jest.fn()
    subscribeSlashCommands(cb)
    unregisterCommandsByPlugin("px")
    expect(cb).toHaveBeenCalledTimes(1)
  })
})

describe("slash-command registry (lib/slash-commands/registry)", () => {
  it("register / get round-trips a command", () => {
    const handler = jest.fn(() => ({ message: "ok" }))
    registerSlashCommand({
      id: "git.status",
      name: "Git status",
      handler,
    })
    expect(getSlashCommand("git.status")?.name).toBe("Git status")
  })

  it("registerSlashCommand validates id and handler", () => {
    expect(() => registerSlashCommand({ id: "", name: "x", handler: () => ({}) })).toThrow(
      /id is required/
    )
    expect(() =>
      // @ts-expect-error intentional bad input
      registerSlashCommand({ id: "x", name: "x", handler: 42 })
    ).toThrow(/handler/)
  })

  it("registerSlashCommand reports replacement on duplicate id", () => {
    registerSlashCommand({ id: "x", name: "first", handler: () => ({}) })
    const result = registerSlashCommand({ id: "x", name: "second", handler: () => ({}) })
    expect(result.replaced).toBe(true)
    expect(getSlashCommand("x")?.name).toBe("second")
  })

  it("rejects a cross-plugin command-id collision (first-wins) and reports it", () => {
    registerSlashCommand({
      id: "shared",
      name: "first",
      handler: () => ({}),
      source: "plugin",
      pluginId: "p1",
    })
    const result = registerSlashCommand({
      id: "shared",
      name: "second",
      handler: () => ({}),
      source: "plugin",
      pluginId: "p2",
    })
    expect(result.replaced).toBe(false)
    expect(getSlashCommand("shared")?.name).toBe("first")
    expect(getPluginPointDiagnostics("p2").some((d) => d.code === "plugin.conflict.rejected")).toBe(
      true
    )
  })

  it("lets the same plugin refresh its own command id", () => {
    registerSlashCommand({
      id: "own",
      name: "v1",
      handler: () => ({}),
      source: "plugin",
      pluginId: "p1",
    })
    const result = registerSlashCommand({
      id: "own",
      name: "v2",
      handler: () => ({}),
      source: "plugin",
      pluginId: "p1",
    })
    expect(result.replaced).toBe(true)
    expect(getSlashCommand("own")?.name).toBe("v2")
  })

  it("unregisterSlashCommand drops a single entry", () => {
    registerSlashCommand({ id: "x", name: "x", handler: () => ({}) })
    expect(unregisterSlashCommand("x")).toBe(true)
    expect(unregisterSlashCommand("x")).toBe(false)
    expect(getSlashCommand("x")).toBeUndefined()
  })

  it("unregisterCommandsByPlugin only removes that plugin's commands", () => {
    registerSlashCommand({ id: "a", name: "a", handler: () => ({}), pluginId: "p1" })
    registerSlashCommand({ id: "b", name: "b", handler: () => ({}), pluginId: "p1" })
    registerSlashCommand({ id: "c", name: "c", handler: () => ({}), pluginId: "p2" })
    registerSlashCommand({ id: "d", name: "d", handler: () => ({}) }) // no plugin

    expect(unregisterCommandsByPlugin("p1")).toBe(2)
    expect(getSlashCommand("a")).toBeUndefined()
    expect(getSlashCommand("b")).toBeUndefined()
    expect(getSlashCommand("c")).toBeDefined()
    expect(getSlashCommand("d")).toBeDefined()
  })

  it("listCommandsByPlugin filters by pluginId", () => {
    registerSlashCommand({ id: "a", name: "a", handler: () => ({}), pluginId: "p" })
    registerSlashCommand({ id: "b", name: "b", handler: () => ({}) })
    expect(listCommandsByPlugin("p").map((c) => c.id)).toEqual(["a"])
  })

  it("listSlashCommands returns every registered command", () => {
    registerSlashCommand({ id: "a", name: "a", handler: () => ({}) })
    registerSlashCommand({ id: "b", name: "b", handler: () => ({}) })
    expect(
      listSlashCommands()
        .map((c) => c.id)
        .sort()
    ).toEqual(["a", "b"])
  })

  it("retains cold metadata for the same owner only and leaves the live registry untouched", () => {
    const [def] = manifestSlashCommands("p", {
      id: "run",
      name: "/run",
      descriptionKey: "commands.run",
    })
    const i18n = { locales: { en: { "commands.run": "Start" } } }
    bindLazySlashCommands(() => [{ ...def, activationId: "run", i18n }])
    const live = { ...def, handler: () => ({}) }
    registerSlashCommand(live)
    expect(listRoutablePluginCommands()[0]).toMatchObject({ i18n, handler: live.handler })
    expect(getSlashCommand(def.id)).toBe(live)
    expect(live).not.toHaveProperty("i18n")
    unregisterSlashCommand(def.id)
    registerSlashCommand({ ...live, pluginId: "other" })
    expect(listRoutablePluginCommands()[0]).not.toHaveProperty("i18n")
  })

  describe("dispatchSlashCommand", () => {
    it("routes a registered friendly token to the first owner and keeps exact ids authoritative", async () => {
      const first = jest.fn(() => ({ message: "first" }))
      const second = jest.fn(() => ({ message: "second" }))
      registerSlashCommand({
        id: "a.run",
        name: "/go",
        source: "plugin",
        pluginId: "a",
        handler: first,
      })
      registerSlashCommand({
        id: "b.run",
        name: "/go",
        source: "plugin",
        pluginId: "b",
        handler: second,
      })
      await expect(dispatchSlashCommand("/go value")).resolves.toEqual({ message: "first" })
      await expect(dispatchSlashCommand("/b.run value")).resolves.toEqual({ message: "second" })
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(1)
      expect(mockActivate).not.toHaveBeenCalled()
    })

    it.each(["/a.run", "/run", "/go", "/launch", "/a.run#alias:launch"])(
      "activates only the declared owner on the first call to %s",
      async (line) => {
        const declared = ["a", "b"].flatMap((pluginId) =>
          manifestSlashCommands(pluginId, {
            id: "run",
            name: "/go",
            aliases: [" Launch ", "launch"],
          }).map((entry) => ({ ...entry, activationId: "run" }))
        )
        bindLazySlashCommands(() => declared)
        const call = jest.fn(() => ({ message: "executed" }))
        mockActivate.mockImplementation(async (_event, options) => {
          for (const entry of declared.filter(
            (entry) => entry.pluginId === options.targetPluginId
          )) {
            registerSlashCommand({ ...entry, handler: call })
          }
        })
        const context = { sessionId: "s1" }
        await expect(dispatchSlashCommand(line + " two  lines\nhere", context)).resolves.toEqual({
          message: "executed",
        })
        expect(mockActivate).toHaveBeenCalledWith("onCommand:run", { targetPluginId: "a" })
        expect(mockActivate).toHaveBeenCalledTimes(1)
        expect(call).toHaveBeenCalledWith("two  lines\nhere", {
          ...context,
          signal: expect.any(AbortSignal),
        })
        expect(context).toEqual({ sessionId: "s1" })
        expect(call).toHaveBeenCalledTimes(1)
      }
    )

    it("keeps the same friendly owner after activating another plugin by its full id", async () => {
      const commands = ["a", "b"].map((pluginId) => ({
        id: pluginId + ".run",
        name: "go",
        pluginId,
        source: "plugin" as const,
        activationId: "run",
      }))
      bindLazySlashCommands(() => commands)
      mockActivate.mockImplementation(async (_event, options) => {
        const entry = commands.find((entry) => entry.pluginId === options.targetPluginId)!
        registerSlashCommand({ ...entry, handler: () => ({ message: entry.pluginId }) })
      })
      await expect(dispatchSlashCommand("/b.run")).resolves.toEqual({ message: "b" })
      await expect(dispatchSlashCommand("/go")).resolves.toEqual({ message: "a" })
      await expect(dispatchSlashCommand("/b.run")).resolves.toEqual({ message: "b" })
      expect(mockActivate).toHaveBeenCalledTimes(2)
    })

    it.each(["tray", "session", "caller"])(
      "passes Host cancellation to an in-flight %s command",
      async (source) => {
        const caller = new AbortController()
        const original =
          source === "tray"
            ? undefined
            : source === "session"
              ? { sessionId: "s1" }
              : { sessionId: "s1", signal: caller.signal }
        let release!: () => void
        const waiting = new Promise<void>((resolve) => {
          release = resolve
        })
        const write = jest.fn()
        registerSlashCommand({
          id: "p.run",
          name: "run",
          pluginId: "p",
          source: "plugin",
          handler: async (_args, ctx) => {
            await waiting
            if (!ctx?.signal?.aborted) write()
            return { message: "done" }
          },
        })
        const result = dispatchSlashCommand("/run", original)
        await runRuntimeTargetTransition(async () => {})
        release()
        await expect(result).resolves.toBeNull()
        expect(write).not.toHaveBeenCalled()
        expect(caller.signal.aborted).toBe(false)
      }
    )

    it("keeps a confirmed receipt when the caller cancels late", async () => {
      const caller = new AbortController()
      registerSlashCommand({
        id: "p.run",
        name: "run",
        pluginId: "p",
        source: "plugin",
        handler: (_args, ctx) => {
          caller.abort()
          expect(ctx?.signal?.aborted).toBe(true)
          return { message: "confirmed" }
        },
      })
      await expect(dispatchSlashCommand("/run", { signal: caller.signal })).resolves.toEqual({
        message: "confirmed",
      })
    })

    it("does not dispatch into the same plugin re-registered during activation", async () => {
      const [entry] = manifestSlashCommands("a", { id: "run", name: "/go" })
      bindLazySlashCommands(() => [{ ...entry, activationId: "run" }])
      const handler = jest.fn(() => ({ message: "replacement" }))
      mockActivate.mockImplementation(async () => {
        await runRuntimeTargetTransition(async () => {
          registerSlashCommand({ ...entry, handler })
        })
      })
      await expect(dispatchSlashCommand("/go")).resolves.toBeNull()
      expect(mockActivate).toHaveBeenCalledTimes(1)
      expect(handler).not.toHaveBeenCalled()
    })

    it("rejects registered plugin commands during a transition but leaves native commands available", async () => {
      const handler = jest.fn(() => ({ message: "stale" }))
      registerSlashCommand({ id: "p.go", name: "go", pluginId: "p", source: "plugin", handler })
      registerSlashCommand({
        id: "native",
        name: "native",
        source: "builtin",
        handler: () => ({ message: "native" }),
      })
      await runRuntimeTargetTransition(async () => {
        await expect(dispatchSlashCommand("/native")).resolves.toEqual({ message: "native" })
        await expect(dispatchSlashCommand("/p.go")).resolves.toBeNull()
      })
      expect(handler).not.toHaveBeenCalled()
      await expect(dispatchSlashCommand("/p.go")).resolves.toEqual({ message: "stale" })
    })

    it("waits for an unlocked eager renderer before resolving the first command", async () => {
      await jest.isolateModulesAsync(async () => {
        const { dispatchSlashCommand, registerSlashCommand } = await import("./registry")
        const { activatePluginRuntimeAccount, clearPluginRuntimeAccount } =
          await import("@/lib/plugin/security/account-runtime-gate")
        const {
          __resetBootCapabilitiesForTesting,
          markBootCapabilityReady,
          getBootDiagnosticsSnapshot,
        } = await import("@/lib/boot/capabilities")
        __resetBootCapabilitiesForTesting("eager")
        Object.defineProperty(globalThis, "window", { configurable: true, value: {} })
        const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
          await import("@/lib/runtime/runtime-target-context")
        activatePluginRuntimeAccount("acct_command_owner")
        setActiveRuntimeTargetContext("acct_command_owner", "host-a")
        try {
          const request = dispatchSlashCommand("/p.run")
          expect(getBootDiagnosticsSnapshot().pending).toContain("plugin-runtime")
          registerSlashCommand({
            id: "p.run",
            name: "go",
            pluginId: "p",
            source: "plugin",
            handler: () => ({ message: "ran" }),
          })
          markBootCapabilityReady("plugin-runtime")
          await expect(request).resolves.toEqual({ message: "ran" })
          expect(mockActivate).not.toHaveBeenCalled()
        } finally {
          clearActiveRuntimeTargetContext()
          clearPluginRuntimeAccount()
          Reflect.deleteProperty(globalThis, "window")
          __resetBootCapabilitiesForTesting("eager")
        }
      })
    })

    it("measures the complete plugin slash dispatch including cold activation", async () => {
      const perf = await import("@/lib/perf/perf-marker")
      const key = perf.PERF_NAMESPACE + "plugin:slash-dispatch:a"
      performance.clearMeasures(key)
      const [entry] = manifestSlashCommands("a", { id: "run", name: "/go" })
      bindLazySlashCommands(() => [{ ...entry, activationId: "run" }])
      let activated = 0
      let finished = 0
      mockActivate.mockImplementation(async () => {
        activated = performance.now()
        registerSlashCommand({
          ...entry,
          handler: () => {
            finished = performance.now()
            return { message: "done" }
          },
        })
      })
      try {
        expect(await dispatchSlashCommand("/go private argument")).toEqual({ message: "done" })
        const entries = performance.getEntriesByName(key, "measure")
        expect(entries).toHaveLength(1)
        const { startTime, duration } = entries[0]!
        expect(startTime).toBeLessThanOrEqual(activated)
        expect(startTime + duration).toBeGreaterThanOrEqual(finished)
      } finally {
        performance.clearMeasures(key)
      }
    })

    it("does not execute a command cancelled during activation", async () => {
      const [entry] = manifestSlashCommands("a", { id: "run", name: "/go" })
      bindLazySlashCommands(() => [{ ...entry, activationId: "run" }])
      const controller = new AbortController()
      const handler = jest.fn(() => ({}))
      mockActivate.mockImplementation(async () => {
        registerSlashCommand({ ...entry, handler })
        controller.abort()
      })
      await expect(dispatchSlashCommand("/go", { signal: controller.signal })).resolves.toBeNull()
      expect(handler).not.toHaveBeenCalled()
    })

    it("reads the command catalog once per declaration change", async () => {
      const [entry] = manifestSlashCommands("a", { id: "run", name: "/go" })
      const read = jest.fn(() => [{ ...entry, activationId: "run" }])
      const binding = bindLazySlashCommands(read)
      await dispatchSlashCommand("/go")
      await dispatchSlashCommand("/go")
      expect(read).toHaveBeenCalledTimes(1)
      binding.changed()
      await dispatchSlashCommand("/go")
      expect(read).toHaveBeenCalledTimes(2)
    })

    it("does not reroute a failed or disabled lazy command to another owner", async () => {
      const declared = manifestSlashCommands("a", { id: "run", name: "/go" })
      bindLazySlashCommands(() => declared.map((entry) => ({ ...entry, activationId: "run" })))
      const wrong = jest.fn(() => ({ message: "wrong owner" }))
      mockActivate.mockImplementation(async () => {
        registerSlashCommand({
          id: "a.run",
          name: "go",
          source: "plugin",
          pluginId: "b",
          handler: wrong,
        })
      })
      await expect(dispatchSlashCommand("/go")).resolves.toBeNull()
      expect(wrong).not.toHaveBeenCalled()
    })

    it("returns null for non-slash inputs", async () => {
      expect(await dispatchSlashCommand("hello")).toBeNull()
    })

    it("returns null when the command is not registered", async () => {
      expect(await dispatchSlashCommand("/missing arg")).toBeNull()
    })

    it("dispatches the registered handler with parsed args", async () => {
      const handler = jest.fn(async (args) => ({ message: `got: ${args}` }))
      registerSlashCommand({ id: "echo", name: "Echo", handler })
      const result = await dispatchSlashCommand("/echo hello world")
      expect(handler).toHaveBeenCalledWith("hello world", undefined)
      expect(result?.message).toBe("got: hello world")
    })

    it("passes empty args when no payload follows the command", async () => {
      const handler = jest.fn(async () => ({}))
      registerSlashCommand({ id: "ping", name: "Ping", handler })
      await dispatchSlashCommand("/ping")
      expect(handler).toHaveBeenCalledWith("", undefined)
    })

    it("forwards the context object", async () => {
      const handler = jest.fn(async (_args, ctx) => ({ payload: ctx }))
      registerSlashCommand({ id: "ctx", name: "Ctx", handler })
      const quickAction = {
        surface: "selection" as const,
        selection: {
          candidateId: "c1",
          sourceApp: "TextEdit",
          origin: "accessibility" as const,
          capturedAt: 1,
          truncated: false,
          contentTypes: [],
          editable: true,
          replaceCapability: "paste" as const,
        },
      }
      const result = await dispatchSlashCommand("/ctx", { sessionId: "s1", quickAction })
      expect(result?.payload).toEqual({ sessionId: "s1", quickAction })
    })
  })

  describe("seedBuiltinSlashCommands", () => {
    it("mirrors active builtins as descriptor entries with source='builtin'", () => {
      seedBuiltinSlashCommands([
        { name: "clear", description: "Clear chat" },
        { name: "help", description: "Show help", argumentHint: "<topic>" },
      ])
      const seeded = listSlashCommands()
      expect(seeded).toHaveLength(2)
      const help = getSlashCommand("help")
      expect(help?.source).toBe("builtin")
      expect(help?.shortcut).toBe("<topic>")
    })

    it("skips disabled builtins", () => {
      seedBuiltinSlashCommands([
        { name: "compact", description: "(pending)", disabled: true },
        { name: "clear", description: "Clear chat" },
      ])
      expect(listSlashCommands().map((c) => c.id)).toEqual(["clear"])
    })

    it("seed handler returns the composer-deferral hint", async () => {
      seedBuiltinSlashCommands([{ name: "clear", description: "Clear chat" }])
      const result = await dispatchSlashCommand("/clear")
      expect(result?.message).toMatch(/built-in chat command/)
    })

    it("is idempotent on repeat calls", () => {
      seedBuiltinSlashCommands([{ name: "clear", description: "Clear chat" }])
      seedBuiltinSlashCommands([{ name: "clear", description: "Clear chat (updated)" }])
      const list = listSlashCommands()
      expect(list).toHaveLength(1)
      expect(list[0].description).toBe("Clear chat (updated)")
    })

    it("forwards the optional category and defaults to 'chat'", () => {
      seedBuiltinSlashCommands([
        { name: "status", description: "Diagnostics", category: "diagnostics" },
        { name: "clear", description: "Clear chat" },
      ])
      expect(getSlashCommand("status")?.category).toBe("diagnostics")
      expect(getSlashCommand("clear")?.category).toBe("chat")
    })
  })
})

it("uses the Host-correlated command attempt without trusting public context fields", async () => {
  const context = { sessionId: "session", executionRunId: "forged" }
  registerSlashCommand({
    id: "bound.command",
    name: "bound",
    pluginId: "bound",
    handler: async (_args, received) => {
      expect(received).toBe(context)
      await Promise.resolve()
      expect(pluginExecutionContext("bound")?.executionRunId).toBe("host-attempt")
      return { message: "bound" }
    },
  })
  await withHostCommandExecution(
    context,
    { sessionId: "session", executionRunId: "host-attempt" },
    async () => {
      await expect(dispatchSlashCommand("/bound.command", context)).resolves.toEqual({
        message: "bound",
      })
    }
  )
  expect(pluginExecutionContext("bound")).toBeUndefined()
})

it("does not borrow an awaiting local dispatch for an unrelated runless command", async () => {
  let release!: () => void
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  registerSlashCommand({
    id: "background-bound.command",
    name: "background",
    pluginId: "background-bound",
    handler: async () => {
      await Promise.resolve()
      expect(pluginExecutionContext("background-bound")).toEqual({ executionRunId: "" })
      return { message: "background" }
    },
  })
  const pending = withPluginExecutionContext(
    "background-bound",
    { executionRunId: "local-awaiting" },
    () => waiting
  )
  try {
    await expect(dispatchSlashCommand("/background-bound.command")).resolves.toEqual({
      message: "background",
    })
  } finally {
    release()
    await pending
  }
  expect(pluginExecutionContext("background-bound")).toBeUndefined()
})

describe("slashCommandCredentialContext", () => {
  it("is the bound run for a Host-bound dispatch", async () => {
    const ctx = { sessionId: "s1" }
    await withHostCommandExecution(ctx, { sessionId: "s1", executionRunId: "run-1" }, async () => {
      expect(slashCommandCredentialContext(ctx, "cmd")).toEqual({
        sessionId: "s1",
        executionRunId: "run-1",
      })
    })
  })

  it("is the local person only for the Host UI's direct invocation of that same command", async () => {
    const ctx = { sessionId: "s1" }
    await withDirectSlashInvocation(ctx, "cmd", async () => {
      expect(slashCommandCredentialContext(ctx, "cmd")).toEqual({
        localAuthorization: LOCAL_PERSON_RUN,
        sessionId: "s1",
      })
      expect(slashCommandCredentialContext(ctx, "other")).toBeUndefined()
    })
    // The proof ends with the invocation.
    expect(slashCommandCredentialContext(ctx, "cmd")).toBeUndefined()
  })

  it("is nobody for an unbound dispatch or a copied context", async () => {
    const ctx = { sessionId: "s1" }
    expect(slashCommandCredentialContext(undefined, "cmd")).toBeUndefined()
    expect(slashCommandCredentialContext(ctx, "cmd")).toBeUndefined()
    await withDirectSlashInvocation(ctx, "cmd", async () => {
      expect(slashCommandCredentialContext({ ...ctx }, "cmd")).toBeUndefined()
    })
  })
})
