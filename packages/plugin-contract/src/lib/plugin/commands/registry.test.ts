import {
  registerInterceptor,
  __resetInterceptorDispatchForTesting,
  __resetInterceptorRegistryForTesting,
} from "../interceptors"
import {
  executeCommandWithOptions,
  invokeGuardedCommand,
  observeCommandExecutions,
  type CommandExecutionRecord,
  type UiActionInvokeValue,
} from "./registry"
import {
  CommandNotFoundError,
  __resetCommandRegistryForTesting,
  executeCommand,
  getCommand,
  getCommands,
  listCommandsByPlugin,
  registerCommand,
  subscribeCommandRegistry,
  unregisterCommand,
  unregisterCommandsByPlugin,
} from "./registry"
import { reservePluginOwnership } from "../registries/createOverlayRegistry"

describe("command registry", () => {
  beforeEach(() => {
    __resetCommandRegistryForTesting()
  })

  describe("registration", () => {
    it("keeps a paused owner's command key reserved without executing the old handler", () => {
      registerCommand({ id: "shared", pluginId: "consumer", handler: jest.fn() })
      const reservation = reservePluginOwnership("consumer")
      try {
        unregisterCommandsByPlugin("consumer")
        registerCommand({ id: "shared", pluginId: "provider", handler: jest.fn() })
        expect(getCommand("shared")).toBeUndefined()
        registerCommand({ id: "shared", pluginId: "consumer", handler: jest.fn() })
        expect(getCommand("shared")?.pluginId).toBe("consumer")
      } finally {
        reservation.dispose()
      }
    })
    it("registers a command and returns a dispose function", () => {
      const dispose = registerCommand({
        id: "hello.world",
        pluginId: null,
        handler: () => "hi",
      })
      expect(getCommand("hello.world")?.id).toBe("hello.world")
      dispose()
      expect(getCommand("hello.world")).toBeUndefined()
    })

    it("keeps another owner's command and its disposer cannot remove the incumbent", async () => {
      const handler = jest.fn(() => 1)
      registerCommand({ id: "x", pluginId: "a", handler })
      const rejected = registerCommand({ id: "x", pluginId: "b", handler: () => 2 })
      rejected()
      expect(await executeCommand("x")).toBe(1)
      expect(getCommand("x")?.pluginId).toBe("a")
    })

    it("is idempotent on unregister", () => {
      registerCommand({ id: "x", pluginId: null, handler: () => 1 })
      unregisterCommand("x")
      // Second unregister should not throw.
      expect(() => unregisterCommand("x")).not.toThrow()
    })

    it.each([null, "plugin-a"])(
      "a stale disposer cannot remove a replacement owned by %s",
      (pluginId) => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
        try {
          const disposeOld = registerCommand({ id: "x", pluginId, handler: () => "old" })
          const replacement = jest.fn(() => "new")
          const disposeNew = registerCommand({ id: "x", pluginId, handler: replacement })
          disposeOld()
          disposeOld()
          expect(getCommand("x")?.handler).toBe(replacement)
          disposeNew()
          expect(getCommand("x")).toBeUndefined()
        } finally {
          warn.mockRestore()
        }
      }
    )

    it("gives repeated registration of the same object distinct ownership", () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
      try {
        const registration = { id: "x", pluginId: null, handler: () => "value" }
        const disposeOld = registerCommand(registration)
        const disposeNew = registerCommand(registration)
        disposeOld()
        expect(getCommand("x")?.handler).toBe(registration.handler)
        disposeNew()
        expect(getCommand("x")).toBeUndefined()
      } finally {
        warn.mockRestore()
      }
    })
  })

  describe("execution", () => {
    it("executes the handler and returns its result", async () => {
      registerCommand({ id: "math.add", pluginId: null, handler: (a, b) => Number(a) + Number(b) })
      const result = await executeCommand<number>("math.add", 2, 3)
      expect(result).toBe(5)
    })

    it("awaits async handlers", async () => {
      registerCommand({
        id: "async.echo",
        pluginId: null,
        handler: async (s) => `${String(s)}!`,
      })
      const result = await executeCommand<string>("async.echo", "hi")
      expect(result).toBe("hi!")
    })

    it("throws CommandNotFoundError for unknown ids", async () => {
      await expect(executeCommand("does.not.exist")).rejects.toBeInstanceOf(CommandNotFoundError)
    })
  })

  describe("listing", () => {
    it("returns sorted command ids", () => {
      registerCommand({ id: "b", pluginId: null, handler: () => 1 })
      registerCommand({ id: "a", pluginId: null, handler: () => 1 })
      expect(getCommands()).toEqual(["a", "b"])
    })

    it("filters internal commands when requested", () => {
      registerCommand({ id: "_internal", pluginId: null, handler: () => 1 })
      registerCommand({ id: "public", pluginId: null, handler: () => 1 })
      expect(getCommands(true)).toEqual(["public"])
      expect(getCommands(false)).toEqual(["_internal", "public"])
    })

    it("lists commands by plugin id", () => {
      registerCommand({ id: "p1.a", pluginId: "p1", handler: () => 1 })
      registerCommand({ id: "p1.b", pluginId: "p1", handler: () => 1 })
      registerCommand({ id: "p2.a", pluginId: "p2", handler: () => 1 })
      expect(
        listCommandsByPlugin("p1")
          .map((c) => c.id)
          .sort()
      ).toEqual(["p1.a", "p1.b"])
    })
  })

  describe("bulk unregister", () => {
    it("removes every command registered by a plugin", () => {
      registerCommand({ id: "p1.a", pluginId: "p1", handler: () => 1 })
      registerCommand({ id: "p1.b", pluginId: "p1", handler: () => 1 })
      registerCommand({ id: "p2.a", pluginId: "p2", handler: () => 1 })
      const removed = unregisterCommandsByPlugin("p1")
      expect(removed).toBe(2)
      expect(getCommands()).toEqual(["p2.a"])
    })

    it("returns zero when plugin had nothing registered", () => {
      expect(unregisterCommandsByPlugin("nope")).toBe(0)
    })
  })

  describe("subscriptions", () => {
    it("notifies listeners about register / unregister events", async () => {
      const events: string[] = []
      const dispose = subscribeCommandRegistry((e) => {
        events.push(`${e.type}:${e.id}`)
      })
      registerCommand({ id: "a", pluginId: null, handler: () => 1 })
      unregisterCommand("a")
      await flushMicrotasks()
      expect(events).toEqual(expect.arrayContaining(["register:a", "unregister:a"]))
      dispose()
    })

    it("emits a synthetic register for every existing entry on subscribe", async () => {
      registerCommand({ id: "preexisting", pluginId: null, handler: () => 1 })
      const events: string[] = []
      const dispose = subscribeCommandRegistry((e) => {
        events.push(`${e.type}:${e.id}`)
      })
      await flushMicrotasks()
      expect(events).toContain("register:preexisting")
      dispose()
    })

    it("survives a listener that throws", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
      try {
        const dispose = subscribeCommandRegistry(() => {
          throw new Error("listener boom")
        })
        registerCommand({ id: "a", pluginId: null, handler: () => 1 })
        await flushMicrotasks()
        expect(warn).toHaveBeenCalled()
        dispose()
      } finally {
        warn.mockRestore()
      }
    })
  })
})

describe("ui.action.invoke guard (ADR-0189)", () => {
  beforeEach(() => {
    __resetInterceptorRegistryForTesting()
    __resetInterceptorDispatchForTesting()
    __resetCommandRegistryForTesting()
  })

  const guard = (
    registrationId: string,
    handler: (value: UiActionInvokeValue) => unknown
  ): void => {
    registerInterceptor({
      registrationId,
      pluginId: "policy",
      pluginInstanceId: "policy#1",
      generation: 1,
      realmId: "global",
      pointId: "ui.action.invoke",
      semantic: "guard",
      trustTier: "community",
      order: {},
      timeoutMs: 500,
      handler: handler as never,
      source: "interceptors",
      runtime: "frontend",
    })
  }

  it("keeps protected input out of interceptors and rechecks before release", async () => {
    const handler = jest.fn()
    registerCommand({ id: "cmd.a", pluginId: "policy-target", handler })
    const inspect = jest.fn(() => ({ decision: "pass" }))
    guard("g1", inspect)
    const entry = getCommand("cmd.a")!
    await expect(
      invokeGuardedCommand(
        entry,
        {
          guardArgs: [],
          beforeDispatch: async () => () => {
            throw new Error("authorization retired")
          },
        },
        "protected input"
      )
    ).rejects.toThrow("authorization retired")
    expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ args: [] }), expect.anything())
    expect(handler).not.toHaveBeenCalled()
  })

  it("runs the handler when every guard passes", async () => {
    const handler = jest.fn(() => "ran")
    registerCommand({ id: "cmd.a", pluginId: "policy-target", handler })
    guard("g1", () => ({ decision: "pass" }))
    await expect(executeCommand("cmd.a")).resolves.toBe("ran")
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("does not run the handler when a guard denies", async () => {
    const handler = jest.fn()
    registerCommand({ id: "cmd.b", pluginId: "policy-target", handler })
    guard("g1", () => ({ decision: "deny", reason: "policy" }))
    await expect(executeCommand("cmd.b")).rejects.toThrow(/deny on "ui.action.invoke"/)
    expect(handler).not.toHaveBeenCalled()
  })

  it("guards a handler resolved outside the registry the same way", async () => {
    const handler = jest.fn(() => "ran")
    const seen: UiActionInvokeValue[] = []
    guard("g1", (value) => {
      seen.push(value)
      return { decision: "deny", reason: "policy" }
    })
    await expect(
      invokeGuardedCommand({ id: "manifest.cmd", pluginId: "p", handler }, {})
    ).rejects.toThrow(/deny on "ui.action.invoke"/)
    expect(handler).not.toHaveBeenCalled()
    expect(seen[0]).toMatchObject({ commandId: "manifest.cmd", pluginId: "p", origin: "user" })
  })

  it("denies when the guard itself crashes — fail-closed", async () => {
    const handler = jest.fn()
    registerCommand({ id: "cmd.c", pluginId: "policy-target", handler })
    guard("g1", () => {
      throw new Error("policy engine crashed")
    })
    await expect(executeCommand("cmd.c")).rejects.toThrow()
    expect(handler).not.toHaveBeenCalled()
  })

  it("passes the invocation origin to the guard as provenance", async () => {
    const seen: UiActionInvokeValue[] = []
    registerCommand({ id: "cmd.d", pluginId: "policy-target", handler: () => "ok" })
    guard("g1", (value) => {
      seen.push(value)
      return { decision: "pass" }
    })

    await executeCommandWithOptions("cmd.d", { origin: "model" }, 1, 2)
    expect(seen[0]).toMatchObject({ commandId: "cmd.d", origin: "model", args: [1, 2] })

    // A user gesture is provenance, not a grant — the guard still runs for it.
    await executeCommand("cmd.d")
    expect(seen[1]?.origin).toBe("user")
  })

  it("skips the guard round-trip entirely when no plugin registered one", async () => {
    const handler = jest.fn(() => "ok")
    registerCommand({ id: "cmd.e", pluginId: "policy-target", handler })
    await expect(executeCommand("cmd.e")).resolves.toBe("ok")
  })

  it("still throws CommandNotFoundError before consulting any guard", async () => {
    const seen = jest.fn(() => ({ decision: "pass" }))
    guard("g1", seen)
    await expect(executeCommand("cmd.missing")).rejects.toThrow(CommandNotFoundError)
    expect(seen).not.toHaveBeenCalled()
  })
})

function flushMicrotasks(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0))
}

describe("plugin command executions (U08)", () => {
  let records: CommandExecutionRecord[]
  let stop: () => void
  beforeEach(() => {
    __resetInterceptorRegistryForTesting()
    __resetInterceptorDispatchForTesting()
    __resetCommandRegistryForTesting()
    records = []
    stop = observeCommandExecutions((record) => records.push(record))
  })

  const summary = () => records.map(({ pluginId, commandId, ok }) => ({ pluginId, commandId, ok }))

  it.each([true, false])(
    "keeps late command results with the original subscribers (ok: %s)",
    async (ok) => {
      let release!: () => void
      const pending = new Promise<void>((resolve) => {
        release = resolve
      })
      const remove = registerCommand({
        id: "p.run",
        pluginId: "p",
        handler: async () => {
          await pending
          if (!ok) throw new Error("previous")
          return "previous"
        },
      })
      const stable = jest.fn()
      const returning = jest.fn()
      const releaseFirst = observeCommandExecutions(returning)
      const unsubscribe = observeCommandExecutions(stable)
      const first = executeCommand("p.run")
      stop()
      remove()
      const replacement = jest.fn()
      releaseFirst()
      const releaseNext = observeCommandExecutions(returning)
      stop = observeCommandExecutions(replacement)
      registerCommand({ id: "p.run", pluginId: "p", handler: () => "next" })
      release()
      if (ok) await expect(first).resolves.toBe("previous")
      else await expect(first).rejects.toThrow("previous")
      expect(records).toEqual([])
      expect(stable).toHaveBeenCalledTimes(1)
      expect(replacement).not.toHaveBeenCalled()
      expect(returning).not.toHaveBeenCalled()
      releaseNext()
      unsubscribe()
      await expect(executeCommand("p.run")).resolves.toBe("next")
      expect(replacement).toHaveBeenCalledTimes(1)
    }
  )

  it("will not invoke a retired registered command after its dispatch check", async () => {
    const handler = jest.fn()
    const remove = registerCommand({ id: "p.old", pluginId: "p", handler })
    const run = executeCommandWithOptions("p.old", {
      beforeDispatch: async () => {
        remove()
        registerCommand({ id: "p.old", pluginId: "p", handler: () => "next" })
        return () => {}
      },
    })
    await expect(run).rejects.toThrow("p.old")
    expect(handler).not.toHaveBeenCalled()
    expect(summary()).toEqual([])
    await expect(executeCommand("p.old")).resolves.toBe("next")
  })

  it("reports each run of a plugin's own command once, from any entry point", async () => {
    registerCommand({ id: "p.run", pluginId: "p", handler: () => "done" })
    await executeCommand("p.run")
    await executeCommandWithOptions("p.run", { origin: "model" })
    await invokeGuardedCommand(getCommand("p.run")!, { guardArgs: [] })
    expect(summary()).toEqual([
      { pluginId: "p", commandId: "p.run", ok: true },
      { pluginId: "p", commandId: "p.run", ok: true },
      { pluginId: "p", commandId: "p.run", ok: true },
    ])
    expect(records[0].durationMs).toBeGreaterThanOrEqual(0)
  })

  it("reports a failed run with what the handler threw, and still throws it", async () => {
    const failure = new TypeError("bad input")
    registerCommand({
      id: "p.fail",
      pluginId: "p",
      handler: () => {
        throw failure
      },
    })
    await expect(executeCommand("p.fail")).rejects.toBe(failure)
    expect(records).toEqual([
      expect.objectContaining({ pluginId: "p", commandId: "p.fail", ok: false, error: failure }),
    ])
  })

  it("counts a nested command once and the outer one once", async () => {
    registerCommand({ id: "p.inner", pluginId: "p", handler: () => undefined })
    registerCommand({
      id: "p.outer",
      pluginId: "p",
      handler: async () => {
        await executeCommand("p.inner")
      },
    })
    await executeCommand("p.outer")
    expect(summary().map((record) => record.commandId)).toEqual(["p.inner", "p.outer"])
  })

  it("counts a forwarding entry's run only at the command it reaches", async () => {
    registerCommand({ id: "p.target", pluginId: "p", handler: () => "done" })
    registerCommand({
      id: "_qa:p:target",
      pluginId: "p",
      forwards: true,
      handler: () => executeCommand("p.target"),
    })
    await expect(executeCommand("_qa:p:target")).resolves.toBe("done")
    expect(summary()).toEqual([{ pluginId: "p", commandId: "p.target", ok: true }])
  })

  it("reports nothing for a run a guard denied, a host command, or a manifest command", async () => {
    registerCommand({ id: "host.cmd", pluginId: null, handler: () => undefined })
    await executeCommand("host.cmd")
    // A manifest command reached from a quick action: its `onCommand` dispatch reports it.
    await invokeGuardedCommand({ id: "p.manifest", pluginId: "p", handler: () => undefined }, {})
    registerCommand({ id: "p.denied", pluginId: "p", handler: jest.fn() })
    registerInterceptor({
      registrationId: "deny",
      pluginId: "policy",
      pluginInstanceId: "policy#1",
      generation: 1,
      realmId: "global",
      pointId: "ui.action.invoke",
      semantic: "guard",
      trustTier: "community",
      order: {},
      timeoutMs: 500,
      handler: (() => ({ decision: "deny", reason: "policy" })) as never,
      source: "interceptors",
      runtime: "frontend",
    })
    await expect(executeCommand("p.denied")).rejects.toThrow(/deny/)
    expect(records).toEqual([])
  })

  it("never lets an observer change the command's result, and stops when disposed", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const unobserve = observeCommandExecutions(() => {
      throw new Error("observer bug")
    })
    registerCommand({ id: "p.run", pluginId: "p", handler: () => "done" })
    await expect(executeCommand("p.run")).resolves.toBe("done")
    expect(warn).toHaveBeenCalled()
    unobserve()
    stop()
    await executeCommand("p.run")
    expect(records).toHaveLength(1)
    warn.mockRestore()
  })
})
