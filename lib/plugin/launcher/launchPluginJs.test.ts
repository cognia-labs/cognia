import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import {
  buildLaunchArgv,
  deriveScopeFromManifest,
  launchPluginJs,
  nodePermissionArgs,
  nodePermissionSupport,
  type NodePermissionScope,
  type PluginJsHostInvoker,
  type PluginJsHostSubscriber,
  encodeNodePluginValue,
  reviveNodePluginValue,
} from "./launchPluginJs"

const mockTauriInvoke = jest.fn()
const mockTauriListen = jest.fn()
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockTauriInvoke(...args),
}))
jest.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => mockTauriListen(...args),
}))

describe("nodePermissionSupport", () => {
  it("reports scoped filesystem grants as supported", () => {
    expect(nodePermissionSupport("filesystem:read")).toEqual({
      available: true,
    })
    expect(nodePermissionSupport("filesystem:write")).toEqual({
      available: true,
    })
  })

  it("keeps in-process network and subprocess grants visible but unavailable", () => {
    expect(nodePermissionSupport("network:fetch")).toMatchObject({
      available: false,
      reason: "network-broker-missing",
    })
    expect(nodePermissionSupport("process:spawn")).toMatchObject({
      available: false,
      reason: "subprocess-broker-missing",
    })
  })
})

const EMPTY_SCOPE: NodePermissionScope = {
  permissions: [],
  readPaths: [],
  writePaths: [],
  netHosts: [],
  allowedSubprocesses: [],
}

describe("nodePermissionArgs", () => {
  it("always emits --permission as the first arg", () => {
    expect(nodePermissionArgs(EMPTY_SCOPE)[0]).toBe("--permission")
  })

  it("omits read/write/net/child flags when their lists are empty", () => {
    expect(nodePermissionArgs(EMPTY_SCOPE)).toEqual(["--permission"])
  })

  it("emits one --allow-fs-read flag per path", () => {
    const args = nodePermissionArgs({
      ...EMPTY_SCOPE,
      readPaths: ["/etc", "/var/log"],
    })
    expect(args).toEqual(["--permission", "--allow-fs-read=/etc", "--allow-fs-read=/var/log"])
  })

  it("emits scoped filesystem read and write flags when fully populated", () => {
    const args = nodePermissionArgs({
      permissions: [],
      readPaths: ["/r"],
      writePaths: ["/w"],
      netHosts: [],
      allowedSubprocesses: [],
    })
    expect(args).toEqual(["--permission", "--allow-fs-read=/r", "--allow-fs-write=/w"])
  })

  it("does not emit wildcards — empty list ≠ allow all", () => {
    const args = nodePermissionArgs(EMPTY_SCOPE)
    expect(args.join(" ")).not.toContain("*")
  })

  it("drops wildcard grant values instead of emitting Node allow-all flags", () => {
    const args = nodePermissionArgs({
      permissions: [],
      readPaths: ["*"],
      writePaths: ["/tmp", "*"],
      netHosts: ["*"],
      allowedSubprocesses: ["*"],
    })
    expect(args).toEqual(["--permission", "--allow-fs-write=/tmp"])
    expect(args.join(" ")).not.toContain("*")
  })

  it("rejects network host grants because Node has no host-scoped network flag", () => {
    expect(() =>
      nodePermissionArgs({
        permissions: [],
        readPaths: [],
        writePaths: [],
        netHosts: ["api.example.com"],
        allowedSubprocesses: [],
      })
    ).toThrow(/network grants require a scoped host broker/)
  })

  it("rejects subprocess allowlists instead of emitting broad child-process access", () => {
    expect(() =>
      nodePermissionArgs({
        permissions: [],
        readPaths: [],
        writePaths: [],
        netHosts: [],
        allowedSubprocesses: ["git"],
      })
    ).toThrow(/subprocess grants require a scoped host broker/)
  })
})

describe("deriveScopeFromManifest", () => {
  it("treats missing concrete inputs as empty lists, not wildcards", () => {
    const scope = deriveScopeFromManifest(["filesystem:read"], {})
    expect(scope.readPaths).toEqual([])
    expect(scope.writePaths).toEqual([])
    expect(scope.netHosts).toEqual([])
    expect(scope.allowedSubprocesses).toEqual([])
  })

  it("passes concrete lists through verbatim", () => {
    const scope = deriveScopeFromManifest(["filesystem:write"], {
      writePaths: ["/tmp", "/cache"],
    })
    expect(scope.writePaths).toEqual(["/tmp", "/cache"])
  })
})

describe("buildLaunchArgv", () => {
  it("places node-permission flags before the entry path", () => {
    const argv = buildLaunchArgv("./entry.mjs", {
      ...EMPTY_SCOPE,
      readPaths: ["/r"],
    })
    expect(argv).toEqual(["--permission", "--allow-fs-read=/r", "./entry.mjs"])
  })

  it("appends extra args after the entry path", () => {
    const argv = buildLaunchArgv("./entry.mjs", EMPTY_SCOPE, ["--flag", "value"])
    expect(argv).toEqual(["--permission", "./entry.mjs", "--flag", "value"])
  })
})

type Frame = Record<string, unknown> & { type: string; id?: string }

function residentHost(onFrame: (frame: Frame, emit: (frame: Frame) => void) => void) {
  const inbox: Frame[] = []
  const invoker = jest.fn(async (command: string, args: Record<string, unknown>) => {
    if (command === "plugin_launch_js")
      return {
        command: "node",
        argv: ["--permission"],
        generation: "generation",
      }
    if (command === "plugin_js_status") return true
    if (command === "plugin_stop_js") return undefined
    if (command === "plugin_deactivate_js") {
      onFrame({ type: "deactivate", id: "deactivate" }, (frame) => inbox.push(frame))
      return undefined
    }
    expect(command).toBe("plugin_invoke_js_callback")
    expect(args.callbackId).toBe("$exchange")
    expect(args.generation).toBe("generation")
    for (const frame of (args.args as { frames: Frame[] }).frames)
      onFrame(frame, (reply) => inbox.push(reply))
    if (!inbox.length) await new Promise((resolve) => setTimeout(resolve, 1))
    return { frames: inbox.splice(0) }
  })
  return invoker
}

const launchOptions = {
  pluginId: "demo",
  entryPath: "index.mjs",
  cwd: "/plugins/demo",
  scope: EMPTY_SCOPE,
}

describe("launchPluginJs", () => {
  it("launches a generation-bound resident process and stops it", async () => {
    const invoker = residentHost((frame, emit) => {
      if (frame.type === "activate")
        emit({ type: "activated", id: frame.id, hooks: {}, exports: {} })
      else if (frame.type === "invoke") emit({ type: "result", id: frame.id, value: frame.args })
      else if (frame.type === "deactivate") emit({ type: "result", id: frame.id })
    })
    const result = await launchPluginJs({
      ...launchOptions,
      hostInvoker: invoker as PluginJsHostInvoker,
    })
    expect(invoker).toHaveBeenNthCalledWith(1, "plugin_launch_js", {
      pluginId: "demo",
      pluginPath: "/plugins/demo",
      entry: "index.mjs",
      extraArgs: [],
    })
    await expect(result.process.isRunning()).resolves.toBe(true)
    await expect(result.invokeCallback("callback", ["value"])).resolves.toEqual(["value"])
    await result.deactivate()
    expect(invoker).toHaveBeenCalledWith(
      "plugin_deactivate_js",
      expect.objectContaining({ generation: "generation" })
    )
    expect(invoker).toHaveBeenCalledWith("plugin_stop_js", {
      pluginId: "demo",
      generation: "generation",
    })
    expect(result.process.killed).toBe(true)
    await expect(result.invokeCallback("callback", [])).rejects.toThrow("stopped")
  })

  it("forwards generation and per-request aborts, releases listeners and revives typed failures", async () => {
    const lifecycle = new AbortController()
    const job = new AbortController()
    const remove = jest.spyOn(job.signal, "removeEventListener")
    const signals: string[] = []
    const aborted: string[] = []
    let invocationId: string | undefined
    const invoker = residentHost((frame, emit) => {
      if (frame.type === "activate") {
        const snapshot = frame.snapshot as { lifecycleSignal: { $abortSignal: { id: string } } }
        signals.push(snapshot.lifecycleSignal.$abortSignal.id)
        emit({ type: "activated", id: frame.id, hooks: {}, exports: {} })
      }
      if (frame.type === "invoke") {
        invocationId = frame.id
        const args = frame.args as { nested: { signal: { $abortSignal: { id: string } } } }[]
        signals.push(args[0].nested.signal.$abortSignal.id)
      }
      if (frame.type === "abort") {
        aborted.push(String(frame.signalId))
        if (aborted.length === 2)
          emit({
            type: "error",
            id: invocationId,
            error: "busy",
            errorDetails: { name: "StoreError", code: 42, retryable: true, private: "omit" },
          })
      }
    })
    const result = await launchPluginJs({
      ...launchOptions,
      context: { lifecycle: { signal: lifecycle.signal } },
      requestTimeoutMs: 1000,
      hostInvoker: invoker as PluginJsHostInvoker,
    })
    try {
      const pending = result.invokeCallback("job", [{ nested: { signal: job.signal } }])
      job.abort()
      lifecycle.abort()
      await expect(pending).rejects.toMatchObject({
        name: "StoreError",
        message: "busy",
        code: 42,
        retryable: true,
      })
      expect(aborted).toEqual([signals[1], signals[0]])
      expect(remove).toHaveBeenCalled()
    } finally {
      await result.process.kill()
    }
  })

  it("B09 waits for pending activation host calls even after an early activated frame", async () => {
    let settle!: () => void
    const pending = new Promise<void>((resolve) => {
      settle = resolve
    })
    const set = jest.fn(() => pending)
    const invoker = residentHost((frame, emit) => {
      if (frame.type === "activate") {
        emit({
          type: "call",
          id: "write",
          requestId: frame.id,
          path: "storage.set",
          args: ["key", "value"],
        })
        emit({ type: "activated", id: frame.id, hooks: {}, exports: {} })
      }
    })
    let done = false
    const activation = launchPluginJs({
      ...launchOptions,
      context: { storage: { set } },
      hostInvoker: invoker as PluginJsHostInvoker,
    }).then((result) => {
      done = true
      return result
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(set).toHaveBeenCalledWith("key", "value")
    expect(done).toBe(false)
    settle()
    const result = await activation
    await result.process.kill()
  })

  it("B09 rejects activation and kills the child when a host call rejects", async () => {
    const invoker = residentHost((frame, emit) => {
      if (frame.type === "activate")
        emit({
          type: "call",
          id: "write",
          requestId: frame.id,
          path: "storage.set",
          args: ["key", "value"],
        })
    })
    await expect(
      launchPluginJs({
        ...launchOptions,
        hostInvoker: invoker as PluginJsHostInvoker,
        context: {
          storage: {
            set: async () => {
              throw new Error("write denied")
            },
          },
        },
      })
    ).rejects.toThrow("write denied")
    expect(invoker).toHaveBeenCalledWith(
      "plugin_stop_js",
      expect.objectContaining({ generation: "generation" })
    )
  })

  it("returns host call errors to a callback so it can recover", async () => {
    let invocationId: string | undefined
    const invoker = residentHost((frame, emit) => {
      if (frame.type === "activate")
        emit({ type: "activated", id: frame.id, hooks: {}, exports: {} })
      if (frame.type === "invoke") {
        invocationId = frame.id
        emit({
          type: "call",
          id: "read",
          requestId: frame.id,
          path: "storage.get",
          args: ["missing"],
        })
      }
      if (frame.type === "reply") {
        expect(frame.error).toBe("read denied")
        expect(frame.errorDetails).toEqual({ name: "StoreError", code: "DENIED", retryable: false })
        emit({ type: "result", id: invocationId, value: "fallback" })
      }
    })
    const result = await launchPluginJs({
      ...launchOptions,
      context: {
        storage: {
          get: async () => {
            throw Object.assign(new Error("read denied"), {
              name: "StoreError",
              code: "DENIED",
              retryable: false,
              private: "omit",
            })
          },
        },
      },
      hostInvoker: invoker as PluginJsHostInvoker,
    })
    await expect(result.invokeCallback("read", [])).resolves.toBe("fallback")
    await result.process.kill()
  })

  it("B08 sends the real config and snapshots synchronous configuration reads", async () => {
    const config = { answer: 42 }
    const invoker = residentHost((frame, emit) => {
      if (frame.type === "activate") {
        expect(frame.snapshot).toMatchObject({ pluginId: "demo", config })
        emit({ type: "activated", id: frame.id, hooks: {}, exports: {} })
      }
    })
    const result = await launchPluginJs({
      ...launchOptions,
      context: { config },
      hostInvoker: invoker as PluginJsHostInvoker,
    })
    await result.process.kill()
  })

  it("B07 serves nested callback reads and writes and disposes registered host handles", async () => {
    const dispose = jest.fn()
    const storage = {
      get: jest.fn(async () => "host-value"),
      set: jest.fn(async () => {}),
    }
    const invoker = residentHost((frame, emit) => {
      if (frame.type === "activate")
        emit({
          type: "call",
          id: "registration",
          requestId: frame.id,
          path: "events.on",
          args: ["event", { $callback: "listener" }],
        })
      if (frame.type === "reply" && frame.id === "registration")
        emit({
          type: "activated",
          id: "request:1",
          hooks: { onCommand: { $callback: "listener" } },
          exports: {},
        })
      if (frame.type === "invoke")
        emit({
          type: "call",
          id: "read",
          requestId: frame.id,
          path: "storage.get",
          args: ["key"],
        })
      if (frame.type === "reply" && frame.id === "read")
        emit({ type: "result", id: "request:2", value: frame.value })
      if (frame.type === "deactivate")
        emit({
          type: "call",
          id: "write",
          requestId: frame.id,
          path: "storage.set",
          args: ["closed", true],
        })
      if (frame.type === "reply" && frame.id === "write") emit({ type: "result", id: "deactivate" })
    })
    const on = jest.fn((_event: string, _callback: (...args: unknown[]) => unknown) => dispose)
    const result = await launchPluginJs({
      ...launchOptions,
      context: { storage, events: { on } },
      hostInvoker: invoker as PluginJsHostInvoker,
    })
    expect(on.mock.calls[0][1]).toEqual(expect.any(Function))
    const hooks = result.activation.hooks as {
      onCommand: () => Promise<unknown>
    }
    await expect(hooks.onCommand()).resolves.toBe("host-value")
    await result.deactivate()
    expect(storage.set).toHaveBeenCalledWith("closed", true)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it("disposes handles after activation rollback and refuses unsafe context paths", async () => {
    const dispose = jest.fn()
    const invoker = residentHost((frame, emit) => {
      if (frame.type === "activate")
        emit({
          type: "call",
          id: "register",
          requestId: frame.id,
          path: "events.on",
          args: [],
        })
      if (frame.type === "reply" && frame.id === "register")
        emit({
          type: "call",
          id: "unsafe",
          requestId: "request:1",
          path: "__proto__.pollute",
          args: [],
        })
    })
    await expect(
      launchPluginJs({
        ...launchOptions,
        context: { events: { on: () => ({ dispose }) } },
        hostInvoker: invoker as PluginJsHostInvoker,
      })
    ).rejects.toThrow("unsafe")
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it("keeps class handles in the generation table and snapshots their data", async () => {
    class Handle {
      label = "host-handle"
      disposed = false
      dispose() {
        this.disposed = true
      }
    }
    const handle = new Handle()
    const invoker = residentHost((frame, emit) => {
      if (frame.type === "activate") {
        emit({ type: "call", id: "handle", requestId: frame.id, path: "events.on", args: [] })
      }
      if (frame.type === "reply") {
        expect(frame.value).toMatchObject({
          $hostHandle: { id: "handle", path: [], properties: { label: "host-handle" } },
        })
        emit({ type: "activated", id: "request:1", hooks: {}, exports: {} })
      }
    })
    const result = await launchPluginJs({
      ...launchOptions,
      context: { events: { on: () => handle } },
      hostInvoker: invoker as PluginJsHostInvoker,
    })
    await result.process.kill()
    expect(handle.disposed).toBe(true)
  })

  it("restores host handles passed back to context after their registration settles", async () => {
    const dispose = jest.fn()
    const register = jest.fn()
    const invoker = residentHost((frame, emit) => {
      if (frame.type === "activate") {
        emit({ type: "call", id: "handle", requestId: frame.id, path: "events.on", args: [] })
        emit({
          type: "call",
          id: "register",
          requestId: frame.id,
          path: "lifecycle.register",
          args: [{ $hostHandle: { id: "handle", path: [] } }],
        })
        emit({ type: "activated", id: frame.id, hooks: {}, exports: {} })
      }
    })
    const result = await launchPluginJs({
      ...launchOptions,
      context: { events: { on: async () => dispose }, lifecycle: { register } },
      hostInvoker: invoker as PluginJsHostInvoker,
    })
    expect(register).toHaveBeenCalledWith(dispose)
    await result.process.kill()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it("retains failed disposers and allows a failed native stop to be retried", async () => {
    const dispose = jest
      .fn()
      .mockRejectedValueOnce(new Error("handle busy"))
      .mockResolvedValue(undefined)
    const invoker = residentHost((frame, emit) => {
      if (frame.type === "activate")
        emit({ type: "call", id: "handle", requestId: frame.id, path: "events.on", args: [] })
      if (frame.type === "reply")
        emit({ type: "activated", id: "request:1", hooks: {}, exports: {} })
    })
    const implementation = invoker.getMockImplementation()!
    let stops = 0
    invoker.mockImplementation(async (command, args) => {
      if (command === "plugin_stop_js" && ++stops === 1) throw new Error("stop busy")
      return implementation(command, args)
    })
    const result = await launchPluginJs({
      ...launchOptions,
      context: { events: { on: () => dispose } },
      hostInvoker: invoker as PluginJsHostInvoker,
    })
    const error = await result.process.kill().catch((failure) => failure)
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.errors.map((failure: Error) => failure.message)).toEqual([
      "handle busy",
      "stop busy",
    ])
    expect(result.process.killed).toBe(false)
    await result.process.kill()
    expect(dispose).toHaveBeenCalledTimes(2)
    expect(stops).toBe(2)
    expect(result.process.killed).toBe(true)
  })

  it("times out one request without wedging later requests and bounds deactivate", async () => {
    const invoker = residentHost((frame, emit) => {
      if (frame.type === "activate")
        emit({ type: "activated", id: frame.id, hooks: {}, exports: {} })
      if (frame.type === "invoke" && frame.callbackId === "works")
        emit({ type: "result", id: frame.id, value: 42 })
    })
    const result = await launchPluginJs({
      ...launchOptions,
      hostInvoker: invoker as PluginJsHostInvoker,
      requestTimeoutMs: 20,
    })
    await expect(result.invokeCallback("hangs", [])).rejects.toThrow("timed out")
    await expect(result.invokeCallback("works", [])).resolves.toBe(42)
    await expect(result.deactivate()).rejects.toThrow("timed out")
    expect(result.process.killed).toBe(true)
  })

  it("preserves wire markers and cycles in both host directions", () => {
    const ref = Object.defineProperty(
      { $secretRef: "token" },
      Symbol.for("cognia.plugin.secretRef"),
      { value: true }
    )
    const value = {
      ref,
      plain: { $cogniaSecretRef: { $secretRef: "ordinary" } },
      spoof: { $callback: "fake" },
    }
    const revived = reviveNodePluginValue(
      encodeNodePluginValue(value, () => {
        throw new Error("unexpected function")
      }),
      jest.fn()
    ) as typeof value
    expect(
      Object.getOwnPropertyDescriptor(revived.ref, Symbol.for("cognia.plugin.secretRef"))?.value
    ).toBe(true)
    expect(revived.plain).toEqual(value.plain)
    expect(revived.spoof).toEqual(value.spoof)
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => encodeNodePluginValue(cyclic, jest.fn())).toThrow("cycle")
  })

  it("rejects missing plugin ids and entry paths before spawning", async () => {
    const hostInvoker = jest.fn()

    await expect(
      launchPluginJs({
        pluginId: " ",
        entryPath: "index.mjs",
        cwd: "/plugins/demo",
        scope: EMPTY_SCOPE,
        hostInvoker,
      })
    ).rejects.toThrow(/pluginId is required/)

    await expect(
      launchPluginJs({
        pluginId: "demo.node",
        entryPath: " ",
        cwd: "/plugins/demo",
        scope: EMPTY_SCOPE,
        hostInvoker,
      })
    ).rejects.toThrow(/entryPath is required/)

    expect(hostInvoker).not.toHaveBeenCalled()
  })

  it("rejects a missing installed plugin root before spawning", async () => {
    const hostInvoker = jest.fn()

    await expect(
      launchPluginJs({
        pluginId: "demo.node",
        entryPath: "index.mjs",
        scope: EMPTY_SCOPE,
        hostInvoker,
      })
    ).rejects.toThrow(/cwd is required/)

    expect(hostInvoker).not.toHaveBeenCalled()
  })

  it("rejects wildcard argv values after building the full launch command", async () => {
    await expect(
      launchPluginJs({
        pluginId: "demo.node",
        entryPath: "index.mjs",
        cwd: "/plugins/demo",
        scope: EMPTY_SCOPE,
        extraArgs: ["*"],
        hostInvoker: jest.fn(),
      })
    ).rejects.toThrow(/wildcard grants are forbidden/)
  })

  it("uses event-driven frame notifications with zero idle polling and releases callbacks", async () => {
    const receivedFrames: Frame[] = []
    let notifyFrame: (() => void) | null = null
    const unlisten = jest.fn()
    const inbox: Frame[] = []
    let exchangeCalls = 0
    const invoker = jest.fn(async (command: string, args: Record<string, unknown>) => {
      if (command === "plugin_launch_js") {
        return {
          command: "node",
          argv: ["--permission"],
          generation: "gen-ev",
          frameEvents: true,
        }
      }
      if (command === "plugin_stop_js" || command === "plugin_deactivate_js") return undefined
      exchangeCalls += 1
      for (const frame of (args.args as { frames: Frame[] }).frames) {
        receivedFrames.push(frame)
        if (frame.type === "activate") {
          inbox.push({
            type: "activated",
            id: frame.id,
            hooks: { onPing: { $callback: "cb:1" } },
            exports: {},
          })
          notifyFrame?.()
        } else if (frame.type === "invoke") {
          inbox.push({ type: "result", id: frame.id, value: "pong" })
          notifyFrame?.()
        }
      }
      return { frames: inbox.splice(0) }
    })

    const result = await launchPluginJs({
      ...launchOptions,
      hostInvoker: invoker as PluginJsHostInvoker,
      hostSubscriber: async (event, handler) => {
        expect(event).toBe("plugin:node:frame")
        notifyFrame = () => handler({ pluginId: "demo", generation: "gen-ev" } as never)
        return unlisten
      },
    })
    const callsAfterActivate = exchangeCalls
    // Stay idle for 60ms: event-push mode must NOT spin 10Hz $exchange polls.
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(exchangeCalls).toBe(callsAfterActivate)

    // Explicit releaseCallback queues a releaseCallback frame on the wire.
    result.releaseCallback("cb:1")
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(receivedFrames).toContainEqual({ type: "releaseCallback", callbackId: "cb:1" })

    await result.process.kill()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })
})

it("sends compact binary replies and revives child bytes", () => {
  const bytes = new Uint8Array(200 * 1024)
  bytes[0] = 255
  const encoded = encodeNodePluginValue(bytes, jest.fn())
  expect(JSON.stringify(encoded).length).toBeLessThan(300 * 1024)
  expect(reviveNodePluginValue(encoded, jest.fn())).toEqual(bytes)
  const userData = { $bytes: "literal" }
  expect(reviveNodePluginValue(encodeNodePluginValue(userData, jest.fn()), jest.fn())).toEqual(
    userData
  )
})

it("pulls streams and forwards cancellation from a Node plugin to Host", async () => {
  let completed = false
  let signal: AbortSignal | undefined
  async function* chat(options: { signal: AbortSignal }) {
    signal = options.signal
    try {
      yield "first"
      yield "unused"
    } finally {
      completed = true
    }
  }
  const replies: unknown[] = []
  const invoker = residentHost((frame, emit) => {
    if (frame.type === "activate")
      emit({
        type: "call",
        requestId: frame.id,
        id: "stream",
        path: "ai.chat",
        args: [{ signal: { $abortSignal: { id: "signal", aborted: false } } }],
      })
    if (frame.type !== "reply") return
    replies.push(frame.value)
    if (frame.id === "stream")
      emit({ type: "call", id: "pull", handle: "stream", path: "next", args: [] })
    if (frame.id === "pull") {
      emit({ type: "abort", signalId: "signal" })
      emit({ type: "call", id: "close", handle: "stream", path: "return", args: [] })
    }
    if (frame.id === "close") emit({ type: "activated", id: "request:1", hooks: {}, exports: {} })
  })
  const launched = await launchPluginJs({
    ...launchOptions,
    context: { ai: { chat } },
    hostInvoker: invoker as PluginJsHostInvoker,
    requestTimeoutMs: 500,
  })
  await launched.process.kill()
  expect(replies[0]).toEqual({ $stream: "stream" })
  expect(replies[1]).toEqual({ done: false, value: "first" })
  expect(signal?.aborted).toBe(true)
  expect(completed).toBe(true)
})

it("splits large binary host replies and reassembles writes within the exchange limit", async () => {
  const data = new Uint8Array(2 * 1024 * 1024)
  data[0] = 1
  data[data.length - 1] = 255
  let received: Uint8Array | undefined
  const fs = {
    readBinary: () => data,
    writeBinary: (_path: string, bytes: Uint8Array) => {
      received = bytes
    },
  }
  let activation: string | undefined
  let parts = 0
  const invoker = residentHost((frame, emit) => {
    if (frame.type === "activate") {
      activation = frame.id
      emit({ type: "call", id: "read", path: "fs.readBinary", args: ["file"] })
    }
    if (frame.type !== "reply") return
    if (frame.id === "read") {
      if (frame.bytePart) {
        parts++
        emit({ type: "bytePart", id: "write", value: frame.bytePart })
      } else
        emit({ type: "call", id: "write", path: "fs.writeBinary", args: ["file", frame.value] })
    }
    if (frame.id === "write") emit({ type: "activated", id: activation, hooks: {}, exports: {} })
  })
  const result = await launchPluginJs({
    ...launchOptions,
    context: { fs },
    hostInvoker: invoker as PluginJsHostInvoker,
    requestTimeoutMs: 4000,
  })
  await result.process.kill()
  expect(parts).toBeGreaterThan(0)
  expect(Buffer.from(received!).equals(Buffer.from(data))).toBe(true)
})

describe("frame wake-up behind a host invoker (P07)", () => {
  type Handler = (payload: { pluginId: string; generation: string }) => void
  /** A host that answers `activate`, and then only speaks when told to. */
  function quietHost(frameEvents: boolean) {
    const inbox: Frame[] = []
    let handler: Handler | undefined
    let exited = false
    let exchanges = 0
    const invoker = jest.fn(async (command: string, args: Record<string, unknown>) => {
      if (command === "plugin_launch_js")
        return { command: "node", argv: ["--permission"], generation: "generation", frameEvents }
      if (command !== "plugin_invoke_js_callback") return undefined
      exchanges += 1
      const { frames, waitMs } = args.args as { frames: Frame[]; waitMs: number }
      for (const frame of frames) {
        if (frame.type !== "activate") continue
        inbox.push({
          type: "activated",
          id: frame.id,
          hooks: { ping: { $callback: "ping" } },
          exports: {},
        })
        announce()
      }
      if (!inbox.length && waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs))
      if (exited) throw new Error("Node plugin exited before replying")
      return { frames: inbox.splice(0) }
    })
    const announce = (generation = "generation") => handler?.({ pluginId: "demo", generation })
    const subscriber = jest.fn(async (_event: string, next: Handler) => {
      handler = next
      return () => (handler = undefined)
    })
    return {
      launch: (context: object = {}) =>
        launchPluginJs({
          ...launchOptions,
          context,
          hostInvoker: invoker as PluginJsHostInvoker,
          hostSubscriber: subscriber as unknown as PluginJsHostSubscriber,
        }),
      invoker,
      subscriber,
      announce,
      push: (frame: Frame) => {
        inbox.push(frame)
        announce()
      },
      exit: () => {
        exited = true
        announce()
      },
      get exchanges() {
        return exchanges
      },
    }
  }
  const idle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it("sleeps while idle, wakes for a frame the child starts, and ignores other generations", async () => {
    const host = quietHost(true)
    const set = jest.fn()
    const launched = await host.launch({ storage: { set } })
    await idle(20)
    const settled = host.exchanges
    await idle(300)
    host.announce("older-generation")
    await idle(20)
    expect(host.exchanges).toBe(settled)
    host.push({ type: "call", id: "late", path: "storage.set", args: ["key", "value"] })
    await idle(20)
    expect(set).toHaveBeenCalledWith("key", "value")
    await launched.process.kill()
  })

  it("reports the child's exit to an idle plugin at once", async () => {
    const host = quietHost(true)
    const launched = await host.launch()
    await idle(20)
    host.exit()
    await idle(20)
    await expect(launched.process.isRunning()).resolves.toBe(false)
    await expect(launched.invokeCallback("ping", [])).rejects.toThrow("exited before replying")
  })

  it("hears frames through Tauri events when no host is injected", async () => {
    const host = quietHost(true)
    let deliver!: (event: { payload: unknown }) => void
    const unlisten = jest.fn()
    mockTauriInvoke.mockImplementation(host.invoker)
    mockTauriListen.mockImplementation(async (event, handler) => {
      expect(event).toBe("plugin:node:frame")
      deliver = handler
      return unlisten
    })
    host.subscriber("", (payload) => deliver({ payload }))
    const launched = await launchPluginJs(launchOptions)
    await idle(20)
    const settled = host.exchanges
    await idle(250)
    expect(host.exchanges).toBe(settled)
    await launched.process.kill()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it("keeps polling a host that does not announce frames", async () => {
    const host = quietHost(false)
    const launched = await host.launch()
    await idle(20)
    const settled = host.exchanges
    await idle(250)
    expect(host.subscriber).not.toHaveBeenCalled()
    expect(host.exchanges).toBeGreaterThan(settled)
    await launched.process.kill()
  })
})

describe("host state in a real resident process (R04)", () => {
  /** The native host's part, over a real child running the real bootstrap. */
  function realHost(directory: string) {
    let child: ChildProcessWithoutNullStreams
    let inbox: Frame[] = []
    const invoker = async (command: string, args: Record<string, unknown>) => {
      if (command === "plugin_launch_js") {
        child = spawn(globalThis.process.execPath, [
          "--input-type=module",
          "--eval",
          readFileSync(join(__dirname, "../../../scripts/plugin/node-plugin-host.mjs"), "utf8"),
          "resident",
          join(directory, "plugin.mjs"),
          "demo",
        ])
        child.stderr.resume()
        await new Promise<void>((resolve) => {
          createInterface({ input: child.stdout }).on("line", (line) => {
            const frame = JSON.parse(line.slice(line.indexOf("{")))
            if (frame.type === "ready") resolve()
            else inbox.push(frame)
          })
        })
        return { command: "node", argv: ["--permission"], generation: "generation" }
      }
      if (command === "plugin_stop_js") {
        child.kill()
        return undefined
      }
      if (command === "plugin_deactivate_js") {
        child.stdin.write(`${JSON.stringify({ type: "deactivate", id: "deactivate" })}\n`)
        return undefined
      }
      for (const frame of (args.args as { frames: Frame[] }).frames)
        child.stdin.write(`${JSON.stringify(frame)}\n`)
      if (!inbox.length) await new Promise((resolve) => setTimeout(resolve, 2))
      const frames = inbox
      inbox = []
      return { frames }
    }
    return invoker as PluginJsHostInvoker
  }

  it("answers change callbacks, later tool calls and a relaunch with the current config", async () => {
    const directory = mkdtempSync(join(tmpdir(), "cognia-node-state-"))
    writeFileSync(
      join(directory, "plugin.mjs"),
      `export default { activate(ctx) {
        const read = () => [ctx.config.flag, ctx.configuration.get("flag"), ctx.i18n.getCurrentLocale()]
        return {
          onConfigChange: (config) => [config.flag, ...read()],
          tool: read,
          save: async () => { await ctx.configuration.update("flag", "own"); return read() },
        }
      } }`
    )
    let flag = "old"
    let locale = "en"
    const listeners = new Set<() => void>()
    const change = (next: { flag?: string; locale?: string }) => {
      flag = next.flag ?? flag
      locale = next.locale ?? locale
      listeners.forEach((listener) => listener())
    }
    const context = {
      get config() {
        return { flag }
      },
      configuration: { update: async (_key: string, value: string) => change({ flag: value }) },
      i18n: {
        getCurrentLocale: () => locale,
        getAvailableLocales: () => ["en", "zh-CN"],
        getLocaleName: (id: string) => id,
      },
    }
    type Hooks = Record<
      "onConfigChange" | "tool" | "save",
      (...args: unknown[]) => Promise<unknown>
    >
    const launch = async () => {
      const launched = await launchPluginJs({
        ...launchOptions,
        context,
        hostInvoker: realHost(directory),
        subscribeHostState: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      })
      return { launched, hooks: launched.activation.hooks as Hooks }
    }
    try {
      const { launched, hooks } = await launch()
      const saves = ["a", "b"].map((value) => {
        change({ flag: value })
        return hooks.onConfigChange({ flag: value })
      })
      await expect(Promise.all(saves)).resolves.toEqual([
        ["a", "a", "a", "en"],
        ["b", "b", "b", "en"],
      ])
      change({ locale: "zh-CN" })
      await expect(hooks.tool()).resolves.toEqual(["b", "b", "zh-CN"])
      await expect(hooks.save()).resolves.toEqual(["own", "own", "zh-CN"])
      await launched.deactivate()
      expect(listeners.size).toBe(0)

      change({ flag: "while stopped" })
      const relaunched = await launch()
      await expect(relaunched.hooks.tool()).resolves.toEqual([
        "while stopped",
        "while stopped",
        "zh-CN",
      ])
      await relaunched.launched.deactivate()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }, 20_000)
})
