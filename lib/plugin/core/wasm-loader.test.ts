/** @jest-environment jsdom */
import "fake-indexeddb/auto"
/**
 * Tests for wasm-loader.ts
 *
 * The loader is mostly an IPC façade so we mock `@tauri-apps/api/core` and
 * assert that the right commands are invoked with the right payload.
 */

import { addTransport, removeTransport } from "@cognia/logging"
import { withGovernedPluginContext } from "@/lib/plugin/contracts/governed-context"
import type { PluginContext, PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import {
  HOST_BACKGROUND,
  pluginExecutionContext,
  withPluginExecutionContext,
} from "./invocation-identity"

const invokeMock = jest.fn()
const transportCallMock = jest.fn()

jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}))

jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => transportCallMock(...args) },
}))

const installWasmLogSourceMock = jest.fn((): Promise<() => void> => Promise.resolve(() => {}))
jest.mock("@/lib/plugin/wasm-bridge/log-source", () => ({
  installWasmLogSource: () => installWasmLogSourceMock(),
}))

import {
  isWasmHostAvailable,
  loadWasmDefinition,
  callWasmExport,
  unloadWasmPlugin,
  buildWasmToolDefinitions,
  buildWasmNodeDefs,
  buildWasmTriggerDefs,
  updateWasmPluginConfig,
} from "./wasm-loader"
import { usePluginStore } from "@/stores/plugin-runtime"
import { TOOL_TIMEOUT_SLACK_MS, resolveResilienceConfig } from "@/lib/plugin/resilience/config"
import type { PluginToolContext } from "@cognia/plugin-contract/types/plugin/index"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

const baseManifest: PluginManifest = {
  id: "demo.wasm",
  name: "Demo",
  version: "0.0.1",
  description: "x",
  type: "wasm",
  capabilities: [],
  wasmMain: "main.wasm",
  wasm: { apiVersion: "0.1.0" },
  permissions: ["notification"],
}

function setTauri(present: boolean) {
  if (present) {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      get: () => ({}),
    })
  } else {
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore
    delete (window as Record<string, unknown>).__TAURI_INTERNALS__
  }
}

function wasmContext(platform: "desktop" | "web") {
  return withGovernedPluginContext(
    {
      logger: { warn: jest.fn(), info: jest.fn(), debug: jest.fn(), error: jest.fn() },
      config: { foo: "bar" },
    } as unknown as PluginContext,
    { pluginId: baseManifest.id, platform, runtime: "wasm", hasPermission: () => false }
  )
}

beforeEach(() => {
  invokeMock.mockReset()
  transportCallMock.mockReset()
  installWasmLogSourceMock.mockClear()
  delete (globalThis as Record<string, unknown>).__COGNIA_HEADLESS__
})

it("binds direct WASM callbacks through transport settlement", async () => {
  setTauri(true)
  const seen: unknown[] = []
  invokeMock.mockImplementation(async () => {
    await Promise.resolve()
    seen.push(pluginExecutionContext("bound-wasm"))
    return "null"
  })
  await callWasmExport("bound-wasm", "read", {}, "generation")
  const { startToolExecutionRun, LOCAL_PERSON_RUN } =
    await import("@/lib/execution/acting-authority")
  const run = await startToolExecutionRun("wasm-service-attempt", {
    localAuthorization:
      LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
  })
  const context = { executionRunId: run.id }
  await withPluginExecutionContext("bound-wasm", context, () =>
    callWasmExport("bound-wasm", "read", {}, "generation")
  )
  expect(seen).toEqual([expect.objectContaining(HOST_BACKGROUND), expect.objectContaining(context)])
  expect(pluginExecutionContext("bound-wasm")).toBeUndefined()
  await unloadWasmPlugin("bound-wasm", "generation")
})

describe("updateWasmPluginConfig", () => {
  it("re-activates a loaded generation with the updated config", async () => {
    setTauri(true)
    invokeMock.mockResolvedValueOnce({ pluginApiVersion: "0.2.1", generation: "config-generation" })
    await loadWasmDefinition({ ...baseManifest, id: "config.wasm" }, "/plugins/config.wasm")
    invokeMock.mockClear()
    invokeMock.mockResolvedValueOnce({ exports: ["init"] })
    await updateWasmPluginConfig("config.wasm", { rustfmtProgram: "/toolchain/bin/rustfmt" })
    expect(invokeMock).toHaveBeenCalledWith("plugin_wasm_activate", {
      pluginId: "config.wasm",
      generation: "config-generation",
      configJson: JSON.stringify({ rustfmtProgram: "/toolchain/bin/rustfmt" }),
    })
  })

  it("defers unloaded plugin config to the next load", async () => {
    setTauri(true)
    await updateWasmPluginConfig("not-loaded-for-config", { value: 1 })
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("propagates rejected configuration without discarding the generation", async () => {
    setTauri(true)
    invokeMock.mockResolvedValueOnce({ pluginApiVersion: "0.2.1", generation: "stable-generation" })
    await loadWasmDefinition(
      { ...baseManifest, id: "config-failure.wasm" },
      "/plugins/config-failure.wasm"
    )
    invokeMock.mockRejectedValueOnce(new Error("invalid configuration"))
    await expect(
      updateWasmPluginConfig("config-failure.wasm", { rustfmtProgram: "" })
    ).rejects.toThrow("invalid configuration")
    invokeMock.mockResolvedValueOnce({ exports: ["init"] })
    await updateWasmPluginConfig("config-failure.wasm", { rustfmtProgram: "rustfmt" })
    expect(invokeMock).toHaveBeenLastCalledWith(
      "plugin_wasm_activate",
      expect.objectContaining({
        generation: "stable-generation",
      })
    )
  })
})

describe("isWasmHostAvailable", () => {
  it("returns true for either a Tauri or headless native host", () => {
    setTauri(false)
    expect(isWasmHostAvailable()).toBe(false)
    ;(globalThis as Record<string, unknown>).__COGNIA_HEADLESS__ = true
    expect(isWasmHostAvailable()).toBe(true)
    delete (globalThis as Record<string, unknown>).__COGNIA_HEADLESS__
    setTauri(true)
    expect(isWasmHostAvailable()).toBe(true)
  })
})

describe("buildWasmToolDefinitions", () => {
  beforeEach(() => setTauri(true))

  it("maps manifest.tools to PluginTools that dispatch through the tool-execute export", async () => {
    invokeMock.mockResolvedValue(JSON.stringify({ formatted: "fn main() {}" }))
    const manifest: PluginManifest = {
      ...baseManifest,
      tools: [
        {
          name: "format_rust",
          description: "Format a Rust source string",
          parametersSchema: { type: "object", properties: { source: { type: "string" } } },
        },
      ],
    }

    const tools = buildWasmToolDefinitions(manifest, "wasm-gen-1")

    expect(tools).toHaveLength(1)
    expect(tools[0].name).toBe("demo.wasm:format_rust")
    expect(tools[0].pluginId).toBe("demo.wasm")
    expect(tools[0].definition).toEqual({
      name: "format_rust",
      description: "Format a Rust source string",
      parametersSchema: { type: "object", properties: { source: { type: "string" } } },
    })

    const result = await tools[0].execute(
      { kind: "rust", source: "fn main(){}" },
      {} as PluginToolContext
    )

    // The guest receives both a dispatch name and an independent business kind.
    expect(invokeMock).toHaveBeenCalledWith("plugin_wasm_call", {
      pluginId: "demo.wasm",
      generation: "wasm-gen-1",
      exportName: "tool-execute",
      payloadJson: JSON.stringify({
        kind: "format_rust",
        args: { kind: "rust", source: "fn main(){}" },
      }),
    })
    expect(result).toEqual({ formatted: "fn main() {}" })
  })

  it("keeps the declared tool policy the invoker resolves retry and timeout from", () => {
    const manifest: PluginManifest = {
      ...baseManifest,
      resilience: { retryable: true, maxRetries: 2 },
      tools: [
        {
          name: "charge_card",
          description: "Charges a card once",
          parametersSchema: { type: "object" },
          retryable: false,
          timeoutMs: 80_000,
          access: "write",
          pathParams: ["receipt"],
          requiresApproval: true,
        },
      ],
    }
    const [tool] = buildWasmToolDefinitions(manifest, "wasm-gen-1")
    expect(tool.definition).toMatchObject({
      retryable: false,
      timeoutMs: 80_000,
      access: "write",
      pathParams: ["receipt"],
      requiresApproval: true,
    })
    const policy = resolveResilienceConfig(manifest, tool.definition)
    expect(policy.maxRetries).toBe(0)
    expect(policy.timeoutMs).toBe(80_000 + TOOL_TIMEOUT_SLACK_MS)
  })

  it("cancels only the aborted tool call and keeps the generation serving (R02)", async () => {
    const [tool] = buildWasmToolDefinitions(
      {
        ...baseManifest,
        tools: [{ name: "slow", description: "Slow", parametersSchema: { type: "object" } }],
      },
      "wasm-gen-1"
    )
    const settle: Array<(value: string) => void> = []
    invokeMock.mockImplementation((_command, payload: { execution?: { cancel?: boolean } }) =>
      payload.execution?.cancel
        ? Promise.resolve("null")
        : new Promise((resolve) => settle.push(resolve))
    )
    const controller = new AbortController()
    const aborted = tool.execute({ n: 1 }, {
      signal: controller.signal,
    } as unknown as PluginToolContext)
    const other = tool.execute({ n: 2 }, {
      signal: new AbortController().signal,
    } as unknown as PluginToolContext)
    void aborted.catch(() => {})
    while (settle.length < 2) await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    // The native call still answers; its late result must not pass for success.
    settle.forEach((resolve, index) => resolve(String(index + 1)))

    await expect(aborted).rejects.toMatchObject({ name: "AbortError" })
    await expect(other).resolves.toBe(2)
    const starts = invokeMock.mock.calls.filter(([, payload]) => !payload.execution.cancel)
    const cancels = invokeMock.mock.calls.filter(([, payload]) => payload.execution.cancel)
    expect(starts[0][1].execution.id).not.toBe(starts[1][1].execution.id)
    expect(cancels).toEqual([
      [
        "plugin_wasm_call",
        expect.objectContaining({
          generation: "wasm-gen-1",
          execution: { id: starts[0][1].execution.id, cancel: true },
        }),
      ],
    ])
  })

  it("returns an empty list when the manifest declares no tools", () => {
    expect(buildWasmToolDefinitions(baseManifest)).toEqual([])
  })

  it("keeps an unbound manifest tool fenced from future runtime generations", async () => {
    const tools = buildWasmToolDefinitions({
      ...baseManifest,
      tools: [
        {
          name: "unbound",
          description: "Unbound tool",
          parametersSchema: { type: "object" },
        },
      ],
    })

    await expect(tools[0].execute({}, {} as PluginToolContext)).rejects.toThrow(
      "not bound to a runtime generation"
    )
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe("buildWasmNodeDefs", () => {
  beforeEach(() => setTauri(true))

  const nodeManifest: PluginManifest = {
    ...baseManifest,
    workflows: {
      nodes: [
        {
          kind: "action.format",
          typeVersion: 1,
          category: "plugin",
          label: "Format",
          description: "Format source",
          iconName: "Box",
          paramsSchema: { type: "object", properties: { source: { type: "string" } } },
          retryable: false,
          timeoutMs: 5000,
          requires: ["shell"],
        },
      ],
      triggers: [
        {
          kind: "trigger.saved",
          typeVersion: 2,
          label: "File saved",
          description: "A file was saved",
          iconName: "Box",
          paramsSchema: { type: "object" },
          defaultParams: { glob: "*" },
        },
      ],
    },
  }

  it("keeps every declared field of a node and of a trigger", async () => {
    const [node] = buildWasmNodeDefs(nodeManifest, "wasm-gen-1")
    expect(node).toEqual({ ...nodeManifest.workflows!.nodes![0], execute: expect.any(Function) })
    const [trigger] = buildWasmTriggerDefs(nodeManifest)
    expect(trigger).toEqual({
      ...nodeManifest.workflows!.triggers![0],
      start: expect.any(Function),
    })
    // The guest emits on its own, so stopping the source asks nothing of it.
    invokeMock.mockClear()
    await (await trigger.start({} as never)).stop()
    expect(invokeMock).not.toHaveBeenCalled()
    expect(buildWasmTriggerDefs(baseManifest)).toEqual([])
  })

  it("projects manifest.workflows.nodes into executors that route through workflow-node-execute", async () => {
    invokeMock.mockResolvedValue(JSON.stringify({ formatted: "ok" }))
    const defs = buildWasmNodeDefs(nodeManifest, "wasm-gen-1")
    expect(defs).toHaveLength(1)
    expect(defs[0].kind).toBe("action.format")
    expect(defs[0].typeVersion).toBe(1)
    expect(defs[0].retryable).toBe(false)
    expect(defs[0].timeoutMs).toBe(5000)

    const result = await defs[0].execute({
      params: { source: "x" },
      upstream: { n1: { out: 1 } },
    } as unknown as StepExecutionContext)

    // The guest dispatches by the UNPREFIXED manifest kind carried in the payload.
    expect(invokeMock).toHaveBeenCalledWith("plugin_wasm_call", {
      pluginId: "demo.wasm",
      generation: "wasm-gen-1",
      exportName: "workflow-node-execute",
      payloadJson: JSON.stringify({
        kind: "action.format",
        params: { source: "x" },
        upstream: { n1: { out: 1 } },
      }),
    })
    expect(result).toEqual({ output: { formatted: "ok" } })
  })

  it("cancels just the active workflow call without changing its WIT payload", async () => {
    const controller = new AbortController()
    const [node] = buildWasmNodeDefs(nodeManifest, "wasm-gen-1")
    invokeMock.mockClear()
    invokeMock.mockImplementationOnce(() => {
      controller.abort()
      return Promise.resolve("null")
    })
    const ctx = {
      params: {},
      upstream: {},
      signal: controller.signal,
    } as unknown as StepExecutionContext
    await expect(node.execute(ctx)).rejects.toMatchObject({ name: "AbortError" })
    const [start, stop] = invokeMock.mock.calls
    expect(start[1].execution.id).toEqual(expect.any(String))
    expect(JSON.parse(start[1].payloadJson)).toEqual({
      kind: "action.format",
      params: {},
      upstream: {},
    })
    expect(stop).toEqual([
      "plugin_wasm_call",
      expect.objectContaining({
        pluginId: "demo.wasm",
        generation: "wasm-gen-1",
        execution: { id: start[1].execution.id, cancel: true },
      }),
    ])
    await expect(node.execute(ctx)).rejects.toMatchObject({ name: "AbortError" })
    expect(invokeMock).toHaveBeenCalledTimes(2)
  })

  it("returns an empty list when the manifest declares no workflow nodes", () => {
    expect(buildWasmNodeDefs(baseManifest)).toEqual([])
  })
})

describe("loadWasmDefinition", () => {
  beforeEach(() => setTauri(true))

  it("throws when manifest.wasmMain is missing", async () => {
    const bad: PluginManifest = { ...baseManifest, wasmMain: undefined }
    await expect(loadWasmDefinition(bad, "/plugins/demo")).rejects.toThrow(/wasmMain/)
  })

  it("throws when wasm.apiVersion is missing", async () => {
    const bad: PluginManifest = { ...baseManifest, wasm: undefined }
    await expect(loadWasmDefinition(bad, "/plugins/demo")).rejects.toThrow(/apiVersion/)
  })

  it("invokes plugin_wasm_load with the manifest JSON", async () => {
    invokeMock.mockResolvedValueOnce({ pluginApiVersion: "0.1.0", generation: "wasm-gen-1" })
    const def = await loadWasmDefinition(baseManifest, "/plugins/demo")
    expect(invokeMock).toHaveBeenCalledWith(
      "plugin_wasm_load",
      expect.objectContaining({
        pluginId: "demo.wasm",
        pluginPath: "/plugins/demo",
        manifestJson: expect.any(String),
      })
    )
    const sent = JSON.parse(invokeMock.mock.calls[0][1].manifestJson)
    expect(sent.id).toBe("demo.wasm")
    expect(def.manifest.id).toBe("demo.wasm")
  })

  it("hands the host only the preopens the user approved, on every load (A01)", async () => {
    const { replaceWasmGrantRecords } = await import("@/lib/db/wasm-grant-ledger")
    await replaceWasmGrantRecords("demo.wasm", ["/data/approved", "/data/dropped"], "user")
    invokeMock.mockResolvedValueOnce({ pluginApiVersion: "0.2.0", generation: "wasm-gen-2" })
    await loadWasmDefinition(
      {
        ...baseManifest,
        // `/data/new` arrived with an update and was never approved;
        // `/data/dropped` was approved for an older version that declared it.
        wasm: { apiVersion: "0.2.0", fs: { preopens: ["/data/approved", "/data/new"] } },
      },
      "/plugins/demo"
    )
    const sent = JSON.parse(invokeMock.mock.calls[0][1].manifestJson)
    expect(sent.wasm.fs.preopens).toEqual(["/data/approved"])
    await replaceWasmGrantRecords("demo.wasm", [], "user")
  })

  it("mounts no declared preopen the user never approved", async () => {
    invokeMock.mockResolvedValueOnce({ pluginApiVersion: "0.2.0", generation: "wasm-gen-3" })
    await loadWasmDefinition(
      { ...baseManifest, wasm: { apiVersion: "0.2.0", fs: { preopens: ["/home/me"] } } },
      "/plugins/demo"
    )
    const sent = JSON.parse(invokeMock.mock.calls[0][1].manifestJson)
    expect(sent.wasm.fs.preopens).toEqual([])
  })

  it("listens for guest log lines before the first load, so init cannot log unheard", async () => {
    const order: string[] = []
    installWasmLogSourceMock.mockImplementationOnce(async () => {
      order.push("listen")
      return () => {}
    })
    invokeMock.mockImplementationOnce(async (command: string) => {
      order.push(command)
      return { pluginApiVersion: "0.1.0", generation: "wasm-gen-1" }
    })
    await loadWasmDefinition(baseManifest, "/plugins/demo")
    expect(order).toEqual(["listen", "plugin_wasm_load"])
  })

  it("still loads when the log listener cannot be installed", async () => {
    installWasmLogSourceMock.mockRejectedValueOnce(new Error("no event bridge"))
    invokeMock.mockResolvedValueOnce({ pluginApiVersion: "0.1.0", generation: "wasm-gen-1" })
    await expect(loadWasmDefinition(baseManifest, "/plugins/demo")).resolves.toBeDefined()
  })

  it("routes a headless load through the installed service transport", async () => {
    setTauri(false)
    ;(globalThis as Record<string, unknown>).__COGNIA_HEADLESS__ = true
    transportCallMock.mockResolvedValueOnce({
      pluginApiVersion: "0.1.0",
      generation: "wasm-gen-1",
    })

    await loadWasmDefinition(baseManifest, "/plugins/demo")

    expect(transportCallMock).toHaveBeenCalledWith(
      "plugin_wasm_load",
      expect.objectContaining({ pluginId: "demo.wasm", pluginPath: "/plugins/demo" })
    )
    expect(invokeMock).not.toHaveBeenCalled()
    // A headless host keeps guest lines in its own tracing; no WebView listens.
    expect(installWasmLogSourceMock).not.toHaveBeenCalled()
  })

  it("propagates plugin_wasm_load errors with the plugin id", async () => {
    invokeMock.mockRejectedValueOnce(new Error("compile failed"))
    await expect(loadWasmDefinition(baseManifest, "/p")).rejects.toThrow(
      /Failed to load WASM plugin demo\.wasm: compile failed/
    )
  })

  it("activate hook calls plugin_wasm_activate with config JSON", async () => {
    invokeMock.mockResolvedValueOnce({ pluginApiVersion: "0.1.0", generation: "wasm-gen-1" }) // load
    invokeMock.mockResolvedValueOnce({ exports: ["init"] }) // activate
    const def = await loadWasmDefinition(baseManifest, "/p")
    const ctx = wasmContext("desktop")
    expect(() => ctx.logger.info("guest")).toThrow(/logger\.info.*runtime/)
    await def.activate(ctx)
    expect(invokeMock).toHaveBeenLastCalledWith(
      "plugin_wasm_activate",
      expect.objectContaining({ pluginId: "demo.wasm", generation: "wasm-gen-1" })
    )
    const sentCfg = JSON.parse(invokeMock.mock.calls[1][1].configJson)
    expect(sentCfg).toEqual({ foo: "bar" })
  })

  it("returns a stub definition when Tauri is unavailable", async () => {
    setTauri(false)
    const def = await loadWasmDefinition(baseManifest, "/p")
    expect(invokeMock).not.toHaveBeenCalled()
    const ctx = wasmContext("web")
    expect(() => ctx.logger.warn("guest")).toThrow(/logger\.warn.*runtime/)
    const log = jest.fn()
    addTransport({ name: "wasm-loader-test", log })
    try {
      await def.activate(ctx)
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          message: expect.stringContaining("WASM plugin demo.wasm requires a native Cognia host"),
        })
      )
    } finally {
      removeTransport("wasm-loader-test")
    }
  })
})

describe("callWasmExport", () => {
  beforeEach(() => setTauri(true))

  it("invokes plugin_wasm_call and parses JSON result", async () => {
    invokeMock.mockResolvedValueOnce(JSON.stringify({ value: 42 }))
    const out = await callWasmExport<{ value: number }>(
      "demo.wasm",
      "tool-execute",
      { x: 1 },
      "wasm-gen-1"
    )
    expect(invokeMock).toHaveBeenCalledWith(
      "plugin_wasm_call",
      expect.objectContaining({
        pluginId: "demo.wasm",
        generation: "wasm-gen-1",
        exportName: "tool-execute",
        payloadJson: JSON.stringify({ x: 1 }),
      })
    )
    expect(out).toEqual({ value: 42 })
  })

  it("throws when Tauri unavailable", async () => {
    setTauri(false)
    await expect(callWasmExport("p", "f", null)).rejects.toThrow(/host unavailable/i)
  })

  /**
   * X05. The native host drops a guest whose call trapped, timed out or was
   * cancelled. `host` answers like it: a call kills the guest when `interrupt`
   * says so, a call to a dead guest is refused unrun, and activating revives it.
   */
  describe("after an interrupted call took the guest with it", () => {
    const pluginId = "interrupted.wasm"
    const generation = "interrupted-generation"
    const lost = `INSTANCE_LOST: WASM instance unavailable for ${pluginId}; reactivate the plugin`
    let alive: boolean
    let interrupt: string | undefined
    let activation: () => Promise<unknown>
    const ran: string[] = []
    const activations: string[] = []
    const setPluginError = jest.fn()
    let definition: Awaited<ReturnType<typeof loadWasmDefinition>>

    beforeEach(async () => {
      ran.length = 0
      activations.length = 0
      alive = false
      interrupt = undefined
      activation = async () => ({ exports: [] })
      setPluginError.mockReset()
      jest
        .spyOn(usePluginStore, "getState")
        .mockReturnValue({ ...usePluginStore.getState(), setPluginError })
      invokeMock.mockImplementation(async (command: string, args: Record<string, string>) => {
        if (command === "plugin_wasm_load") return { pluginApiVersion: "0.2.2", generation }
        if (command === "plugin_wasm_activate") {
          activations.push(args.configJson)
          const answer = await activation()
          alive = true
          return answer
        }
        if (command === "plugin_wasm_call") {
          if (!alive) throw lost
          const { name } = JSON.parse(args.payloadJson) as { name: string }
          ran.push(name)
          if (name === interrupt) {
            alive = false
            throw `WASM call timed out for ${pluginId}`
          }
          return JSON.stringify({ name })
        }
        if (command === "plugin_wasm_deactivate" || command === "plugin_wasm_unload") alive = false
        return undefined
      })
      definition = await loadWasmDefinition({ ...baseManifest, id: pluginId }, "/plugins/x")
      await definition.activate(wasmContext("desktop"))
    })
    afterEach(() => jest.restoreAllMocks())

    const call = (name: string) => callWasmExport(pluginId, "tool-execute", { name }, generation)

    it("starts the guest again for the next call, with its latest settings", async () => {
      await updateWasmPluginConfig(pluginId, { foo: "changed" })
      interrupt = "slow"
      await expect(call("slow")).rejects.toThrow(/timed out/)
      await expect(call("next")).resolves.toEqual({ name: "next" })
      // The interrupted call may have had effects, so it is not made again.
      expect(ran).toEqual(["slow", "next"])
      expect(activations).toEqual(
        [{ foo: "bar" }, { foo: "changed" }, { foo: "changed" }].map((c) => JSON.stringify(c))
      )
      expect(setPluginError).not.toHaveBeenCalled()
    })

    it("restarts once for every call that finds the guest gone", async () => {
      interrupt = "slow"
      await expect(call("slow")).rejects.toThrow(/timed out/)
      await expect(Promise.all([call("a"), call("b"), call("c")])).resolves.toHaveLength(3)
      expect(activations).toHaveLength(2)
    })

    it("marks the plugin failed when it cannot start again, and tries no more", async () => {
      interrupt = "slow"
      await expect(call("slow")).rejects.toThrow(/timed out/)
      activation = () => Promise.reject("init refused")
      await expect(call("a")).rejects.toThrow(/could not be restarted: init refused/)
      expect(setPluginError).toHaveBeenCalledTimes(1)
      expect(setPluginError).toHaveBeenCalledWith(pluginId, expect.stringMatching(/init refused/))
      await expect(call("b")).rejects.toThrow(/not running/)
      expect(activations).toHaveLength(2)
      expect(ran).toEqual(["slow"])
    })

    it("does not bring back a plugin that was stopped", async () => {
      await definition.deactivate?.(wasmContext("desktop"))
      await expect(call("late")).rejects.toThrow(/not running/)
      expect(activations).toHaveLength(1)
      expect(setPluginError).not.toHaveBeenCalled()
    })

    it("does not repeat a call whose caller has left meanwhile", async () => {
      interrupt = "slow"
      await expect(call("slow")).rejects.toThrow(/timed out/)
      const controller = new AbortController()
      activation = async () => {
        controller.abort(new Error("left"))
        return { exports: [] }
      }
      await expect(
        callWasmExport(pluginId, "tool-execute", { name: "late" }, generation, controller.signal)
      ).rejects.toThrow("left")
      expect(ran).toEqual(["slow"])
    })
  })
})

describe("unloadWasmPlugin", () => {
  it("no-ops when Tauri is unavailable", async () => {
    setTauri(false)
    await unloadWasmPlugin("demo.wasm")
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("invokes plugin_wasm_unload otherwise", async () => {
    setTauri(true)
    invokeMock.mockResolvedValueOnce(true)
    await unloadWasmPlugin("demo.wasm", "wasm-gen-1")
    expect(invokeMock).toHaveBeenCalledWith("plugin_wasm_unload", {
      pluginId: "demo.wasm",
      generation: "wasm-gen-1",
    })
  })

  it("propagates unload errors so lifecycle cleanup remains dirty", async () => {
    setTauri(true)
    invokeMock.mockRejectedValueOnce(new Error("boom"))
    await expect(unloadWasmPlugin("demo.wasm", "wasm-gen-1")).rejects.toThrow("boom")
  })
})

it("S2 WASM guest callback checks live source before native dispatch", async () => {
  const { withPluginExecutionContext } = await import("./invocation-identity")
  setTauri(true)
  invokeMock.mockResolvedValue("{}")
  const manifest = {
    ...baseManifest,
    tools: [
      { name: "s2", description: "s2", parametersSchema: { type: "object", properties: {} } },
    ],
  }
  const tool = buildWasmToolDefinitions(manifest, "wasm-gen-1")[0]
  const before = invokeMock.mock.calls.length
  await expect(
    withPluginExecutionContext(baseManifest.id, { personalEgressBlocked: true }, () =>
      tool.execute({}, {} as PluginToolContext)
    )
  ).rejects.toMatchObject({ code: "personal-egress-denied" })
  expect(invokeMock.mock.calls).toHaveLength(before)
  await withPluginExecutionContext(baseManifest.id, {}, () =>
    tool.execute({}, {} as PluginToolContext)
  )
  expect(invokeMock.mock.calls).toHaveLength(before + 1)
})

it("F7 WASM dispatch keeps the canonical F2 egress fence without an unload lease", async () => {
  const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture()
  await fixture.initialize()
  setTauri(true)
  const { startToolExecutionRun, LOCAL_PERSON_RUN } =
    await import("@/lib/execution/acting-authority")
  const { addPersonalMarksToRun } = await import("@/lib/execution/personal-marks")
  const owner = await startToolExecutionRun("f7-wasm-owner", {
    localAuthorization:
      LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
  })
  const child = await startToolExecutionRun("f7-wasm-child", { parentRunId: owner.id })
  invokeMock.mockResolvedValue("null")
  try {
    await withPluginExecutionContext("f7-wasm", { executionRunId: owner.id }, () =>
      callWasmExport("f7-wasm", "read", {}, "generation")
    )
    await expect(
      addPersonalMarksToRun({ executionRunId: child.id }, [
        { person: { kind: "local-person" }, source: "F7", markedAt: 1 },
      ])
    ).resolves.toBeUndefined()
    const calls = invokeMock.mock.calls.length
    await expect(
      withPluginExecutionContext("f7-wasm", { executionRunId: owner.id }, () =>
        callWasmExport("f7-wasm", "read", { private: true }, "generation")
      )
    ).rejects.toMatchObject({ code: "personal-egress-denied" })
    expect(invokeMock.mock.calls).toHaveLength(calls)
  } finally {
    await fixture.dispose()
  }
})
