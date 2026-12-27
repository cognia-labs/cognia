import type { PluginContext } from "@cognia/plugin-contract/types/plugin/plugin"
import { pluginHasApiPermission } from "@/lib/plugin/api/permission-api"
import { createIPCAPI, getPluginIPC, resetPluginIPC } from "../messaging/ipc"

import {
  routePythonHostRequest,
  unpackHostCallArgs,
  type PythonHostRequestFrame,
} from "./host-request-router"

jest.mock("@/lib/plugin/api/permission-api", () => ({ pluginHasApiPermission: jest.fn() }))

function frame(method: string, params: unknown = {}): PythonHostRequestFrame {
  return { pluginId: "demo", generation: "gen-1", requestId: 1, method, params }
}

function contextWith(shape: Record<string, unknown>): PluginContext {
  return shape as unknown as PluginContext
}

describe("unpackHostCallArgs", () => {
  it("treats a lone args array as positional arguments", () => {
    expect(unpackHostCallArgs({ args: ["a", 2] })).toEqual(["a", 2])
  })

  it("passes a keyword object through as one argument", () => {
    expect(unpackHostCallArgs({ prompt: "hi" })).toEqual([{ prompt: "hi" }])
  })

  it("keeps a mixed call as a single object rather than guessing", () => {
    // host.py packs f(a, b=1) as {args:[a], b:1}; splitting that back into
    // positional+keyword would invent an ordering the wire never carried.
    expect(unpackHostCallArgs({ args: ["a"], b: 1 })).toEqual([{ args: ["a"], b: 1 }])
  })

  it("treats an object whose only key is a non-array args as keywords", () => {
    expect(unpackHostCallArgs({ args: "not-an-array" })).toEqual([{ args: "not-an-array" }])
  })

  it("returns no arguments for empty params", () => {
    expect(unpackHostCallArgs({})).toEqual([])
    expect(unpackHostCallArgs(null)).toEqual([])
    expect(unpackHostCallArgs(undefined)).toEqual([])
  })
})

describe("a process that a Python tool starts", () => {
  const start = jest.fn(async (..._args: unknown[]) => ({ instanceId: "i1" }))
  const ask = (method: string, args: unknown[], invocationId?: string) =>
    routePythonHostRequest(
      { ...frame(method, { args }), ...(invocationId ? { invocationId } : {}) },
      { getContext: () => contextWith({ persistentProcesses: { start, get: start } }) }
    )
  beforeEach(() => start.mockClear())

  it("belongs to the tool call that asks for it", async () => {
    await ask("persistentProcesses.start", ["api"], "call-1")
    await ask("persistentProcesses.start", ["api", { params: { a: 1 } }], "call-2")
    await ask("persistentProcesses.start", ["api", { invocationId: "own" }], "call-3")
    await ask("persistentProcesses.start", ["api", null])
    expect(start.mock.calls).toEqual([
      ["api", { invocationId: "call-1" }],
      ["api", { params: { a: 1 }, invocationId: "call-2" }],
      ["api", { invocationId: "own" }],
      ["api", null],
    ])
  })

  it("is the only call that is given the id", async () => {
    await ask("persistentProcesses.get", ["i1"], "call-1")
    expect(start).toHaveBeenCalledWith("i1")
  })

  it("says why it was refused", async () => {
    const refusal = Object.assign(new Error("The start was not agreed to"), {
      name: "PersistentProcessError",
      reason: "approval_declined",
    })
    start.mockRejectedValueOnce(refusal)
    await expect(ask("persistentProcesses.start", ["api"])).resolves.toEqual({
      ok: false,
      error: "approval_declined: The start was not agreed to",
    })
    start.mockRejectedValueOnce(Object.assign(new Error("disk full"), { reason: "other" }))
    await expect(ask("persistentProcesses.start", ["api"])).resolves.toEqual({
      ok: false,
      error: "disk full",
    })
  })

  it("cannot be followed with a callback, only by waiting for it", async () => {
    const outcome = await ask("persistentProcesses.onChange", [])
    expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining("callback") })
  })
})

describe("routePythonHostRequest", () => {
  it("invokes a namespaced method and returns its result", async () => {
    const run = jest.fn().mockResolvedValue({ text: "ok" })
    const outcome = await routePythonHostRequest(frame("agent.run", { prompt: "hi" }), {
      getContext: () => contextWith({ agent: { run } }),
    })
    expect(outcome).toEqual({ ok: true, result: { text: "ok" } })
    expect(run).toHaveBeenCalledWith({ prompt: "hi" })
  })

  it("resolves nested namespaces so ctx.agent.sessions is reachable", async () => {
    const send = jest.fn().mockResolvedValue("sent")
    const outcome = await routePythonHostRequest(frame("agent.sessions.send", { args: ["x"] }), {
      getContext: () => contextWith({ agent: { sessions: { send } } }),
    })
    expect(outcome).toEqual({ ok: true, result: "sent" })
    expect(send).toHaveBeenCalledWith("x")
  })

  it("round-trips ctx.commands.listSlashCommands now the namespace is open to python", async () => {
    // ADR-0164 deferred this route. The router needed no per-namespace
    // branch: opening `commands` to python in the catalog is what made the
    // SDK emit the frame, and the generic dotted resolution answers it.
    const listSlashCommands = jest
      .fn()
      .mockResolvedValue([{ id: "py.hello", name: "Hello", source: "plugin" }])
    const outcome = await routePythonHostRequest(frame("commands.listSlashCommands", {}), {
      getContext: () => contextWith({ commands: { listSlashCommands } }),
    })
    expect(outcome).toEqual({
      ok: true,
      result: [{ id: "py.hello", name: "Hello", source: "plugin" }],
    })
    expect(listSlashCommands).toHaveBeenCalledWith()
  })

  it("routes ctx.glance.update so a python plugin can publish its glance module", async () => {
    // ADR-0225 §6: the module is declared in the manifest; the data crosses
    // the pipe as one plain object and the guarded API sanitizes it.
    const update = jest.fn()
    const data = { summary: "2 failing", stats: [{ label: "Failing", value: "2" }] }
    const outcome = await routePythonHostRequest(
      frame("glance.update", { args: ["builds", data] }),
      { getContext: () => contextWith({ glance: { update } }) }
    )
    expect(outcome).toEqual({ ok: true, result: null })
    expect(update).toHaveBeenCalledWith("builds", data)
  })

  it("preserves the namespace as `this` so guarded APIs keep their closure", async () => {
    const namespace = {
      secret: "kept",
      read(this: { secret: string }) {
        return this.secret
      },
    }
    const outcome = await routePythonHostRequest(frame("storage.read"), {
      getContext: () => contextWith({ storage: namespace }),
    })
    expect(outcome).toEqual({ ok: true, result: "kept" })
  })

  it("reports a permission denial from the guarded API as an error value", async () => {
    // The guarded API throws; the plugin must receive that as an answer, not
    // as silence it would sit on until its own timeout.
    const outcome = await routePythonHostRequest(frame("fs.readText", { args: ["/etc/passwd"] }), {
      getContext: () =>
        contextWith({
          fs: {
            readText: () => {
              throw new Error("Permission denied: filesystem:read is required")
            },
          },
        }),
    })
    expect(outcome).toEqual({
      ok: false,
      error: "Permission denied: filesystem:read is required",
    })
  })

  it("refuses a method path that is not namespaced", async () => {
    const outcome = await routePythonHostRequest(frame("run"), {
      getContext: () => contextWith({ run: () => "nope" }),
    })
    expect(outcome).toEqual({
      ok: false,
      error: "invalid host call 'run': expected '<namespace>.<method>'",
    })
  })

  it.each(["__proto__.polluted", "agent.constructor", "agent._private", "_agent.run"])(
    "refuses the private or prototype path %s",
    async (method) => {
      const outcome = await routePythonHostRequest(frame(method), {
        getContext: () => contextWith({ agent: { run: () => "x" } }),
      })
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.error).toContain("private path")
    }
  )

  it("refuses when the plugin has no active context", async () => {
    const outcome = await routePythonHostRequest(frame("agent.run"), { getContext: () => null })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.error).toContain("no active context")
  })

  it("reports an unknown namespace and an unknown method distinctly", async () => {
    const missingNamespace = await routePythonHostRequest(frame("ghost.run"), {
      getContext: () => contextWith({ agent: {} }),
    })
    expect(missingNamespace.ok).toBe(false)
    if (!missingNamespace.ok) expect(missingNamespace.error).toContain("'ghost' is not available")

    const missingMethod = await routePythonHostRequest(frame("agent.ghost"), {
      getContext: () => contextWith({ agent: {} }),
    })
    expect(missingMethod.ok).toBe(false)
    if (!missingMethod.ok) expect(missingMethod.error).toContain("is not a function")
  })

  it.each(["events.ipc.call", "events.ipc.getExposedMethods", "events.ipc.describeExposedMethods"])(
    "routes the Python RPC surface %s",
    async (method) => {
      const fn = jest.fn().mockResolvedValue({ value: 2 })
      const leaf = method.split(".").at(-1)!
      const outcome = await routePythonHostRequest(
        frame(method, { args: ["library", "add", [1]] }),
        {
          getContext: () => contextWith({ events: { ipc: { [leaf]: fn } } }),
        }
      )
      expect(outcome).toEqual({ ok: true, result: { value: 2 } })
      expect(fn).toHaveBeenCalledWith("library", "add", [1])
    }
  )

  it("returns streaming descriptors from the guarded service discovery method", async () => {
    const methods = [{ name: "watch", streaming: true }]
    const describeExposedMethods = jest.fn(() => methods)
    const context = contextWith({ services: { describeExposedMethods } })
    const result = await routePythonHostRequest(
      frame("services.describeExposedMethods", { args: ["weather"] }),
      { getContext: () => context }
    )
    expect(result).toEqual({ ok: true, result: methods })
    expect(describeExposedMethods).toHaveBeenCalledWith("weather")
  })

  it.each([
    "events.ipc.expose",
    "events.ipc.exposeStream",
    "events.ipc.expose.call",
    "events.bus.on",
    "events.bus.getHistory.apply",
    "events.emit",
    "libraries.importModule",
    "db.query",
  ])("rejects raw requests for non-Python method %s before touching context", async (method) => {
    const getContext = jest.fn()
    const outcome = await routePythonHostRequest(frame(method), { getContext })
    expect(outcome).toEqual({ ok: false, error: expect.stringContaining("unavailable to python") })
    expect(getContext).not.toHaveBeenCalled()
  })

  it("rejects raw callback registration even in Python-enabled namespaces", async () => {
    const register = jest.fn()
    const outcome = await routePythonHostRequest(frame("agent.context.registerProvider"), {
      getContext: () => contextWith({ agent: { context: { registerProvider: register } } }),
    })
    expect(outcome).toEqual({ ok: false, error: expect.stringContaining("host-side callback") })
    expect(register).not.toHaveBeenCalled()
  })

  it.each([
    "agent.guardrails.register",
    "agent.registerExternalAgentAdapter",
    "decisions.registerProvider",
    "workspace.registerBackend",
  ])("rejects %s, which takes a callback without returning a disposer (R09)", async (method) => {
    const getContext = jest.fn()
    const outcome = await routePythonHostRequest(frame(method), { getContext })
    expect(outcome).toEqual({ ok: false, error: expect.stringContaining("host-side callback") })
    expect(getContext).not.toHaveBeenCalled()
  })

  it.each([
    ["agent.context.unregisterProvider", ["p"]],
    ["agent.registerMcpServerPreset", [{ id: "p" }]],
    ["i18n.registerTranslations", ["en", { greeting: "Hello" }]],
  ])("still routes %s, whose arguments are plain data (R09)", async (method, args) => {
    const called = jest.fn()
    const [namespace, ...path] = method.split(".")
    const surface = path.reduceRight<unknown>((member, key) => ({ [key]: member }), called)
    const outcome = await routePythonHostRequest(frame(method, { args }), {
      getContext: () => contextWith({ [namespace]: surface }),
    })
    expect(outcome).toEqual({ ok: true, result: null })
    expect(called).toHaveBeenCalledWith(...args)
  })

  it("normalizes undefined to null because the wire has no undefined", async () => {
    const outcome = await routePythonHostRequest(frame("ui.showToast"), {
      getContext: () => contextWith({ ui: { showToast: () => undefined } }),
    })
    expect(outcome).toEqual({ ok: true, result: null })
  })

  it("errors on a non-serializable result instead of shipping an empty object", async () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const outcome = await routePythonHostRequest(frame("storage.get"), {
      getContext: () => contextWith({ storage: { get: () => cyclic } }),
    })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.error).toContain("not JSON-serializable")
  })

  it("drains an async-iterable chat result into text the wire can carry", async () => {
    // `ctx.ai.chat` returns AsyncIterable<AIChatChunk>; a live generator would
    // arrive in Python as `{}` — an empty answer that looks real.
    async function* chat() {
      yield { content: "Hel" }
      yield { content: "lo" }
      yield {
        content: "!",
        finishReason: "stop",
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      }
    }
    const outcome = await routePythonHostRequest(
      frame("ai.chat", { args: [[{ role: "user", content: "hi" }]] }),
      { getContext: () => contextWith({ ai: { chat } }) }
    )
    expect(outcome).toEqual({
      ok: true,
      result: {
        text: "Hello!",
        finishReason: "stop",
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      },
    })
  })

  it("drains a bare string stream the same way", async () => {
    async function* stream() {
      yield "a"
      yield "b"
    }
    const outcome = await routePythonHostRequest(frame("ai.chat"), {
      getContext: () => contextWith({ ai: { chat: stream } }),
    })
    expect(outcome).toEqual({ ok: true, result: { text: "ab" } })
  })

  it("keeps non-text chunks verbatim instead of dropping them", async () => {
    async function* stream() {
      yield { content: "hi" }
      yield { kind: "tool-call", id: "t1" }
    }
    const outcome = await routePythonHostRequest(frame("ai.chat"), {
      getContext: () => contextWith({ ai: { chat: stream } }),
    })
    expect(outcome).toEqual({
      ok: true,
      result: { text: "hi", chunks: [{ kind: "tool-call", id: "t1" }] },
    })
  })

  it("still ships an embed matrix untouched — plain values are not streams", async () => {
    const embed = jest.fn().mockResolvedValue([[0.1, 0.2], [0.3]])
    const outcome = await routePythonHostRequest(frame("ai.embed", { args: [["a", "b"]] }), {
      getContext: () => contextWith({ ai: { embed } }),
    })
    expect(outcome).toEqual({ ok: true, result: [[0.1, 0.2], [0.3]] })
    expect(embed).toHaveBeenCalledWith(["a", "b"])
  })
})

it("round-trips Python file bytes and rejects malformed writes before touching storage", async () => {
  const bytes = Uint8Array.of(1, 2, 255)
  const writeBinary = jest.fn()
  const deps = {
    getContext: () => contextWith({ fs: { readBinary: async () => bytes, writeBinary } }),
  }
  const read = await routePythonHostRequest(frame("fs.readBinary", { args: ["a"] }), deps)
  expect(read).toEqual({ ok: true, result: { $bytes: "AQL/" } })
  for (const value of [{ $bytes: "AQL/" }, [1, 2, 255]]) {
    expect(
      await routePythonHostRequest(frame("fs.writeBinary", { args: ["b", value] }), deps)
    ).toEqual({ ok: true, result: null })
    expect(writeBinary).toHaveBeenLastCalledWith("b", bytes)
  }
  for (const value of [{ 0: 1 }, [256], [1.1]]) {
    expect(
      await routePythonHostRequest(frame("fs.writeBinary", { args: ["b", value] }), deps)
    ).toMatchObject({ ok: false })
  }
  expect(writeBinary).toHaveBeenCalledTimes(2)
})

it("pulls Python chat one chunk at a time and cancels the underlying stream", async () => {
  const events: string[] = []
  async function* chat(messages: string[], options: { signal: AbortSignal }) {
    expect(messages).toEqual(["hello"])
    options.signal.addEventListener("abort", () => events.push("aborted"))
    try {
      events.push("first")
      yield "one"
      events.push("second")
      yield "two"
    } finally {
      events.push("closed")
    }
  }
  const context = contextWith({ ai: { chat }, lifecycle: { signal: new AbortController().signal } })
  const invoke = (action: string, generation = "gen-1") =>
    routePythonHostRequest(
      {
        ...frame("ai.chat", { $stream: { action, id: "1" }, args: [["hello"]] }),
        generation,
      },
      { getContext: () => context }
    )
  expect(await invoke("open")).toEqual({ ok: true, result: null })
  expect(events).toEqual([])
  expect(await invoke("next", "other")).toMatchObject({ ok: false })
  expect(await invoke("next")).toEqual({ ok: true, result: { done: false, value: "one" } })
  expect(events).toEqual(["first"])
  expect(await invoke("close")).toEqual({ ok: true, result: null })
  expect(events).toEqual(["first", "aborted", "closed"])
  expect(await invoke("next")).toMatchObject({ ok: false })
})

describe("Python streaming RPC", () => {
  const request = (context: PluginContext, method: string, action: string) =>
    routePythonHostRequest(
      frame(method, {
        $stream: { action, id: "1" },
        ...(action === "open" && {
          args: ["provider", "watch", [42], { timeoutMs: 5000, callerId: "spoof" }],
        }),
      }),
      { getContext: () => context }
    )

  it("uses the guarded IPC caller, preserves JSON chunks and cancels on close", async () => {
    const ipc = getPluginIPC()
    const context = contextWith({ events: { ipc: createIPCAPI("demo") } })
    const invoke = (action: string) => request(context, "events.ipc.callStream", action)
    const closed = jest.fn()
    try {
      ipc.registerPlugin("provider", ["ipc:expose"])
      ipc.registerPlugin("demo", ["ipc:call"])
      ipc.exposeStream("provider", {
        watch: async function* (args, ctx) {
          try {
            yield { caller: ctx.callerId, content: args[0] }
            yield "later"
          } finally {
            closed(ctx.signal?.aborted)
          }
        },
      })
      jest.mocked(pluginHasApiPermission).mockReturnValue(false)
      expect(await invoke("open")).toMatchObject({
        ok: false,
        error: expect.stringContaining("ipc:call"),
      })
      jest.mocked(pluginHasApiPermission).mockReturnValue(true)
      expect(await invoke("open")).toEqual({ ok: true, result: null })
      expect(await invoke("next")).toEqual({
        ok: true,
        result: { done: false, value: { caller: "demo", content: 42 } },
      })
      expect(closed).not.toHaveBeenCalled()
      expect(await invoke("close")).toEqual({ ok: true, result: null })
      expect(closed).toHaveBeenCalledWith(true)
      expect(await invoke("next")).toMatchObject({ ok: false })
    } finally {
      resetPluginIPC()
    }
  })

  it("isolates methods and releases completed and failed streams", async () => {
    const services = {
      async *callStream(target: string, method: string, args: unknown[], options: unknown) {
        expect(this).toBe(services)
        expect([target, method, args]).toEqual(["provider", "watch", [42]])
        expect(options).toEqual({ timeoutMs: 5000, signal: expect.any(AbortSignal) })
        yield "one"
      },
    }
    const libraries = {
      callStream: async function* () {
        yield "two"
        throw new Error("stream failed")
      },
    }
    const context = contextWith({ services, libraries })
    const service = (action: string) => request(context, "services.callStream", action)
    const library = (action: string) => request(context, "libraries.callStream", action)
    expect(await service("open")).toMatchObject({ ok: true })
    expect(await library("next")).toMatchObject({ ok: false })
    expect(await library("open")).toMatchObject({ ok: true })
    expect(await service("next")).toMatchObject({ result: { value: "one" } })
    expect(await library("next")).toMatchObject({ result: { value: "two" } })
    expect(await service("next")).toMatchObject({ result: { done: true } })
    expect(await library("next")).toEqual({ ok: false, error: "stream failed" })
    expect(await service("next")).toMatchObject({ ok: false })
    expect(await library("next")).toMatchObject({ ok: false })
  })

  it("refuses raw callStream requests without a pull command", async () => {
    const callStream = jest.fn()
    const context = contextWith({ libraries: { callStream } })
    expect(
      await routePythonHostRequest(frame("libraries.callStream", { args: ["a", "b"] }), {
        getContext: () => context,
      })
    ).toMatchObject({ ok: false })
    expect(callStream).not.toHaveBeenCalled()
  })

  it("allows one read at a time and cancels pending reads on plugin disposal", async () => {
    const lifetime = new AbortController()
    const closed = jest.fn()
    const context = contextWith({
      lifecycle: { signal: lifetime.signal },
      services: {
        async *callStream(
          _target: string,
          _method: string,
          _args: unknown[],
          options: { signal: AbortSignal }
        ) {
          try {
            yield await new Promise((_, reject) => {
              options.signal.addEventListener("abort", () => reject(new Error("disposed")))
            })
          } finally {
            closed()
          }
        },
      },
    })
    const invoke = (action: string) => request(context, "services.callStream", action)
    expect(await invoke("open")).toMatchObject({ ok: true })
    const pending = invoke("next")
    expect(await invoke("next")).toMatchObject({
      ok: false,
      error: expect.stringContaining("pending read"),
    })
    lifetime.abort()
    expect(await pending).toEqual({ ok: false, error: "disposed" })
    expect(await invoke("next")).toMatchObject({ ok: false })
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it("caps concurrent open Python streams at 64 per plugin context", async () => {
    const lifetime = new AbortController()
    const context = contextWith({
      lifecycle: { signal: lifetime.signal },
      ai: {
        async *chat() {
          yield "chunk"
        },
      },
    })
    for (let i = 0; i < 64; i++) {
      const open = await routePythonHostRequest(
        frame("ai.chat", { $stream: { action: "open", id: `s-${i}` }, args: [[]] }),
        { getContext: () => context }
      )
      expect(open).toEqual({ ok: true, result: null })
    }
    const overflow = await routePythonHostRequest(
      frame("ai.chat", { $stream: { action: "open", id: "s-64" }, args: [[]] }),
      { getContext: () => context }
    )
    expect(overflow).toEqual({
      ok: false,
      error: expect.stringContaining("concurrency limit (64)"),
    })
    lifetime.abort()
  })
})
