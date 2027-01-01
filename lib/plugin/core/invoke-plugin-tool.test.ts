const mockEgressTaint = jest.fn(async (..._args: unknown[]) => ({
  verified: true,
  marks: [] as unknown[],
}))
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  readRunPersonalTaint: (...args: unknown[]) => mockEgressTaint(...args),
}))
import { pluginExecutionContext } from "./invocation-identity"
import { allowsOcrToolCall } from "@/lib/claude/ocr-tool-gate"

jest.mock("@/lib/claude/ocr-tool-gate", () => ({ allowsOcrToolCall: jest.fn(async () => true) }))
jest.mock("@/lib/plugin/telemetry/recorder", () => ({ recordPluginTelemetry: jest.fn() }))
import { recordPluginTelemetry } from "@/lib/plugin/telemetry/recorder"
/**
 * Tests for the unified plugin-tool invocation seam.
 *
 * Deps are injected via `__setInvokePluginToolDepsForTesting` so the suite
 * never touches the real manager/guard/broker singletons (which throw or
 * hit Dexie in jsdom).
 */

const mockEnsureBootCapability = jest.fn<Promise<void>, [string]>(async () => undefined)
const mockGetBootProfile = jest.fn(() => "eager")

jest.mock("@/lib/boot/capabilities", () => ({
  ensureBootCapability: (capability: string) => mockEnsureBootCapability(capability),
  getBootProfile: () => mockGetBootProfile(),
}))

const mockActiveRoot = jest.fn<string | undefined, []>(() => "/open/project")
jest.mock("@/lib/plugin/api/workspace-root", () => ({
  getActiveWorkspaceRoot: () => mockActiveRoot(),
}))

import type {
  PluginPermission,
  PluginResilienceConfig,
  PluginTool,
} from "@cognia/plugin-contract/types/plugin/index"

import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"
import { resolveInvocationRoot } from "./invocation-root"
import { __resetRegistryForTesting } from "@/lib/plugin/resilience/breaker-registry"
import {
  registerInterceptor,
  __resetInterceptorDispatchForTesting,
  __resetInterceptorRegistryForTesting,
} from "@/lib/plugin/interceptors"

import {
  __setInvokePluginToolDepsForTesting,
  invokePluginTool,
  PluginToolInvocationError,
  isPluginToolRepeatable,
  resolvePluginToolByName,
  type InvokePluginToolDeps,
} from "./invoke-plugin-tool"

type Tier = "silent" | "confirm" | "forbid"

interface FakePluginState {
  source?: "builtin" | "local"
  status: string
  config?: Record<string, unknown>
  permissions?: PluginPermission[]
  resilience?: PluginResilienceConfig
}

interface DepsConfig {
  plugins?: Record<string, FakePluginState>
  tools?: PluginTool[]
  tiers?: Partial<Record<PluginPermission, Tier>>
  /** Broker answer for confirm-tier prompts. Default true. */
  consentAnswer?: boolean
  /** Called on handleActivationEvent — lets a test flip a plugin's status. */
  onActivationEvent?: (event: string) => void
  sandboxRefs?: Record<string, string>
}

function makeTool(overrides?: Partial<PluginTool>): PluginTool {
  return {
    name: "demo_tool",
    pluginId: "plug-a",
    definition: {
      name: "demo_tool",
      description: "demo",
      parametersSchema: { type: "object" },
    },
    execute: jest.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  }
}

function makeDeps(config: DepsConfig = {}): InvokePluginToolDeps & {
  activationEvents: string[]
  consentRequests: Array<{ pluginId: string; permission: PluginPermission; reason?: string }>
  toolUseRefreshes: string[]
} {
  const plugins: Record<string, FakePluginState> = config.plugins ?? {
    "plug-a": { status: "enabled", config: { apiKey: "secret" } },
  }
  const tools = config.tools ?? [makeTool()]
  const activationEvents: string[] = []
  const toolUseRefreshes: string[] = []
  const consentRequests: Array<{
    pluginId: string
    permission: PluginPermission
    reason?: string
  }> = []

  const broker = {
    request: async (req: { pluginId: string; permission: PluginPermission; reason?: string }) => {
      consentRequests.push(req)
      return config.consentAnswer ?? true
    },
  }

  return {
    activationEvents,
    consentRequests,
    toolUseRefreshes,
    getManager: () => ({
      getPlugin: (pluginId: string) => {
        const state = plugins[pluginId]
        if (!state) return undefined
        return {
          status: state.status,
          source: state.source,
          config: state.config,
          manifest: { permissions: state.permissions, resilience: state.resilience },
        }
      },
      getRegistry: () => ({
        getTool: (name: string) => tools.find((t) => t.name === name),
      }),
      handleActivationEvent: async (event: `onTool:${string}`) => {
        activationEvents.push(event)
        config.onActivationEvent?.(event)
      },
      recordPluginToolUse: (pluginId: string) => {
        toolUseRefreshes.push(pluginId)
      },
    }),
    getGuard: () => ({
      getTier: (_pluginId: string, permission: PluginPermission) =>
        config.tiers?.[permission] ?? "silent",
      checkWithConsent: async (
        pluginId: string,
        permission: PluginPermission,
        b: typeof broker,
        options?: { reason?: string; context?: string }
      ) => {
        const tier = config.tiers?.[permission] ?? "silent"
        if (tier === "forbid") return false
        if (tier === "silent") return true
        return b.request({ pluginId, permission, reason: options?.reason })
      },
    }),
    getBroker: () => broker,
    resolveSandboxRuntimeRef: (sessionId: string) => config.sandboxRefs?.[sessionId],
  }
}

async function expectInvocationError(
  promise: Promise<unknown>,
  code: PluginToolInvocationError["code"]
): Promise<PluginToolInvocationError> {
  try {
    await promise
  } catch (err) {
    expect(err).toBeInstanceOf(PluginToolInvocationError)
    const typed = err as PluginToolInvocationError
    expect(typed.code).toBe(code)
    return typed
  }
  throw new Error(`expected PluginToolInvocationError(${code}) but the promise resolved`)
}

jest.mock("@/lib/task-workspace/remote-workflow", () => ({ remoteWorkflowSession: jest.fn() }))
describe("bundled workflow tool permission boundaries", () => {
  const id = "cognia-workflow-ai"
  const permissions: PluginPermission[] = [
    "workflow:read",
    "canvas:write",
    "canvas:run",
    "connectors:send",
    "session:read",
    "database:read",
  ]
  afterEach(() => __setInvokePluginToolDepsForTesting(null))

  function setup(name: string, source: "builtin" | "local" = "builtin", declared = permissions) {
    const tool = makeTool({ name, pluginId: id })
    const deps = makeDeps({
      plugins: {
        [id]: { status: "enabled", permissions: declared, source },
        reader: { status: "enabled", permissions: ["workflow:read"] },
      },
      tools: [tool],
      tiers: { "canvas:write": "confirm", "canvas:run": "confirm", "connectors:send": "forbid" },
    })
    __setInvokePluginToolDepsForTesting(deps)
    return { tool, deps }
  }
  it.each([
    ["wf_read_graph", []],
    ["wf_propose_batch", ["canvas:write"]],
    ["wf_run_workflow", ["canvas:run"]],
  ] as const)("gates %s on its own operations", async (name, needed) => {
    const { deps, tool } = setup(name)
    await invokePluginTool(id, name, {})
    expect(deps.consentRequests.map((x) => x.permission)).toEqual(needed)
    expect(tool.execute).toHaveBeenCalledTimes(1)
  })
  it("requires database access for resource listings even when graph reads are allowed", async () => {
    const { tool } = setup("wf_list_characters")
    await expectInvocationError(
      invokePluginTool(id, "wf_list_characters", {}, { callerPluginId: "reader" }),
      "permission-denied"
    )
    expect(tool.execute).not.toHaveBeenCalled()
    setup("wf_list_characters", "builtin", ["database:read"])
    await invokePluginTool(id, "wf_list_characters", {})
  })
  it("honours a proposal-only remote session even when direct edits are installed", async () => {
    const workspace = await import("@/lib/task-workspace/remote-workflow")
    const lookup = jest
      .mocked(workspace.remoteWorkflowSession)
      .mockReturnValue({ propose: false } as never)
    try {
      for (const name of [
        "wf_propose_batch",
        "wf_apply_template",
        "wf_add_node",
        "wf_batch_apply",
        "wf_run_workflow",
      ]) {
        const { tool } = setup(name)
        await expectInvocationError(
          invokePluginTool(id, name, { workflowId: "wf" }, { sessionId: "kit" }),
          "permission-denied"
        )
        expect(tool.execute).not.toHaveBeenCalled()
      }
      lookup.mockReturnValue({ propose: true } as never)
      const { tool } = setup("wf_add_node")
      await expectInvocationError(
        invokePluginTool(id, "wf_add_node", { workflowId: "wf" }, { sessionId: "kit" }),
        "permission-denied"
      )
      expect(tool.execute).not.toHaveBeenCalled()
    } finally {
      lookup.mockReset()
    }
  })
  it("requires the caller to hold the exact workflow permissions", async () => {
    setup("wf_read_graph")
    await invokePluginTool(id, "wf_read_graph", {}, { callerPluginId: "reader" })
    const { tool } = setup("wf_propose_batch")
    await expectInvocationError(
      invokePluginTool(id, "wf_propose_batch", {}, { callerPluginId: "reader" }),
      "permission-denied"
    )
    expect(tool.execute).not.toHaveBeenCalled()
  })
  it.each([
    ["wf_read_graph", "local"],
    ["wf_run_workflow_by_name", "builtin"],
    ["wf_subscribe_workflow_fanout", "builtin"],
    ["wf_new_operation", "builtin"],
  ] as const)("keeps consent for %s from %s", async (name, source) => {
    const { tool } = setup(name, source)
    await expectInvocationError(invokePluginTool(id, name, {}), "permission-denied")
    expect(tool.execute).not.toHaveBeenCalled()
  })
  it("does not let a prompt restore a revoked write or drop a stricter tool requirement", async () => {
    const { deps, tool } = setup("wf_add_node")
    const guard = deps.getGuard()
    deps.getGuard = () => ({ ...guard, check: (_id, p) => p !== "canvas:write" })
    await expectInvocationError(invokePluginTool(id, "wf_add_node", {}), "permission-denied")
    expect(deps.consentRequests).toHaveLength(0)
    expect(tool.execute).not.toHaveBeenCalled()
    const read = setup("wf_read_graph")
    read.tool.definition.requiredPermissions = ["connectors:send"]
    await expectInvocationError(invokePluginTool(id, "wf_read_graph", {}), "permission-denied")
    expect(read.tool.execute).not.toHaveBeenCalled()
  })
  it("refuses missing declarations and revoked read grants", async () => {
    setup("wf_read_graph", "builtin", [])
    await expectInvocationError(invokePluginTool(id, "wf_read_graph", {}), "permission-denied")
    const { deps, tool } = setup("wf_read_graph")
    const guard = deps.getGuard()
    deps.getGuard = () => ({ ...guard, check: () => false })
    await expectInvocationError(invokePluginTool(id, "wf_read_graph", {}), "permission-denied")
    expect(tool.execute).not.toHaveBeenCalled()
  })
})

describe("resolvePluginToolByName", () => {
  afterEach(() => {
    __setInvokePluginToolDepsForTesting(null)
  })

  it("resolves the owning plugin id for a registered bare name", async () => {
    __setInvokePluginToolDepsForTesting(makeDeps())

    await expect(resolvePluginToolByName("demo_tool")).resolves.toEqual({ pluginId: "plug-a" })
  })

  it("returns undefined for an unknown name", async () => {
    __setInvokePluginToolDepsForTesting(makeDeps())

    await expect(resolvePluginToolByName("nope")).resolves.toBeUndefined()
  })

  it("returns undefined when the manager is unavailable", async () => {
    __setInvokePluginToolDepsForTesting({
      ...makeDeps(),
      getManager: () => {
        throw new Error("not initialised")
      },
    })

    await expect(resolvePluginToolByName("demo_tool")).resolves.toBeUndefined()
  })
})

describe("isPluginToolRepeatable", () => {
  afterEach(() => {
    __setInvokePluginToolDepsForTesting(null)
  })

  it("is the tool author's word, and only for the plugin that owns the tool", async () => {
    __setInvokePluginToolDepsForTesting(
      makeDeps({ plugins: { "plug-a": { status: "enabled", resilience: { retryable: true } } } })
    )
    await expect(isPluginToolRepeatable("plug-a", "demo_tool")).resolves.toBe(true)
    await expect(isPluginToolRepeatable("plug-b", "demo_tool")).resolves.toBe(false)
    await expect(isPluginToolRepeatable("plug-a", "gone")).resolves.toBe(false)

    __setInvokePluginToolDepsForTesting(makeDeps())
    await expect(isPluginToolRepeatable("plug-a", "demo_tool")).resolves.toBe(false)
  })

  it("is no while the plugins are not up", async () => {
    __setInvokePluginToolDepsForTesting({
      ...makeDeps(),
      getManager: () => {
        throw new Error("not initialised")
      },
    })
    await expect(isPluginToolRepeatable("plug-a", "demo_tool")).resolves.toBe(false)
  })
})

describe("invokePluginTool", () => {
  it.each(["Read", "WebSearch", "Glob"])(
    "G1: marked plugin %s never inherits native ownership",
    async (name) => {
      const tool = makeTool({ name })
      __setInvokePluginToolDepsForTesting(makeDeps({ tools: [tool] }))
      mockEgressTaint.mockResolvedValue({ verified: true, marks: [{}] })
      try {
        await expect(
          invokePluginTool("plug-a", name, {}, { executionRunId: "marked-run" })
        ).rejects.toMatchObject({ code: "personal-egress-denied" })
        expect(tool.execute).not.toHaveBeenCalled()
      } finally {
        mockEgressTaint.mockResolvedValue({ verified: true, marks: [] })
      }
    }
  )

  afterEach(() => {
    __setInvokePluginToolDepsForTesting(null)
    __resetRegistryForTesting()
    mockEnsureBootCapability.mockClear()
    mockGetBootProfile.mockReturnValue("eager")
  })

  it("declines a main renderer dispatch after its Host has been removed", async () => {
    await jest.isolateModulesAsync(async () => {
      const account = await import("@/lib/plugin/security/account-runtime-gate")
      account.activatePluginRuntimeAccount("acct_test")
      mockGetBootProfile.mockReturnValue("main")
      const runtime = await import("./invoke-plugin-tool")
      const deps = makeDeps()
      runtime.__setInvokePluginToolDepsForTesting(deps)
      const lookup = jest.spyOn(deps, "getManager")
      await expect(runtime.invokePluginTool("plug-a", "demo_tool", {})).rejects.toMatchObject({
        code: "aborted",
      })
      expect(mockEnsureBootCapability).not.toHaveBeenCalled()
      expect(lookup).not.toHaveBeenCalled()
    })
  })

  it("waits for eager renderer startup before dispatching the first external tool", async () => {
    Object.defineProperty(globalThis, "window", { configurable: true, value: {} })
    try {
      await jest.isolateModulesAsync(async () => {
        const account = await import("@/lib/plugin/security/account-runtime-gate")
        const route = await import("@/lib/runtime/runtime-target-context")
        account.activatePluginRuntimeAccount("acct_first")
        route.setActiveRuntimeTargetContext("acct_first", "host")
        const runtime = await import("./invoke-plugin-tool")
        const deps = makeDeps()
        const lookup = jest.spyOn(deps, "getManager")
        runtime.__setInvokePluginToolDepsForTesting(deps)
        const startup = Promise.withResolvers<void>()
        mockEnsureBootCapability.mockReturnValueOnce(startup.promise)
        const request = runtime.invokePluginTool("plug-a", "demo_tool", {})
        const before = mockEnsureBootCapability.mock.calls.slice()
        const accessed = lookup.mock.calls.length
        startup.resolve()
        await expect(request).resolves.toMatchObject({ result: { ok: true } })
        expect(before).toEqual([["plugin-runtime"]])
        expect(accessed).toBe(0)
      })
    } finally {
      mockEnsureBootCapability.mockReset().mockResolvedValue(undefined)
      Reflect.deleteProperty(globalThis, "window")
    }
  })

  it("allows a plugin to call an already bound tool during its own startup", async () => {
    mockGetBootProfile.mockReturnValue("main")
    __setInvokePluginToolDepsForTesting(makeDeps())
    await expect(
      invokePluginTool("plug-a", "demo_tool", {}, { callerPluginId: "plug-a" })
    ).resolves.toMatchObject({ result: { ok: true } })
    expect(mockEnsureBootCapability).not.toHaveBeenCalled()
  })

  it("revokes execution on a lock and unlock even if the route stays identical", async () => {
    await jest.isolateModulesAsync(async () => {
      const account = await import("@/lib/plugin/security/account-runtime-gate")
      const route = await import("@/lib/runtime/runtime-target-context")
      account.activatePluginRuntimeAccount("acct_first")
      route.setActiveRuntimeTargetContext("acct_first", "host")
      const runtime = await import("./invoke-plugin-tool")
      const entered = Promise.withResolvers<AbortSignal>()
      const finish = Promise.withResolvers<string>()
      const execute = jest.fn(async (_args, context) => {
        entered.resolve(context.signal)
        return finish.promise
      })
      runtime.__setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))
      const attempt = runtime.invokePluginTool("plug-a", "demo_tool", {})
      const owner = await entered.promise
      account.blockPluginRuntimeAccount()
      account.activatePluginRuntimeAccount("acct_first")
      finish.resolve("stale")
      await expect(attempt).rejects.toMatchObject({ code: "aborted" })
      expect(owner.aborted).toBe(true)
    })
  })

  it("waits for the plugin runtime before executing in the main profile", async () => {
    mockGetBootProfile.mockReturnValue("main")
    __setInvokePluginToolDepsForTesting(makeDeps())

    await invokePluginTool("plug-a", "demo_tool", {})

    expect(mockEnsureBootCapability).toHaveBeenCalledWith("plugin-runtime")
  })

  it.each(["caller", "host"])(
    "releases a %s cancellation while shared startup is pending",
    async (source) => {
      const startup = Promise.withResolvers<void>()
      mockGetBootProfile.mockReturnValue("main")
      mockEnsureBootCapability.mockReturnValueOnce(startup.promise)
      const deps = makeDeps()
      const resolveManager = jest.spyOn(deps, "getManager")
      __setInvokePluginToolDepsForTesting(deps)
      const caller = new AbortController()
      const attempt = invokePluginTool("plug-a", "demo_tool", {}, { signal: caller.signal })
      const settled = expectInvocationError(attempt, "aborted").then(() => "aborted")
      if (source === "caller") caller.abort()
      else await runRuntimeTargetTransition(async () => {})
      const beforeStartup = await Promise.race([
        settled,
        new Promise((resolve) => setTimeout(() => resolve("waiting"), 0)),
      ])
      startup.resolve()
      await settled
      expect(beforeStartup).toBe("aborted")
      expect(resolveManager).not.toHaveBeenCalled()
    }
  )

  it("preserves a confirmed write receipt after late caller cancellation", async () => {
    const caller = new AbortController()
    const receipt = { path: "report.pdf", bytes: 37 }
    const execute = jest.fn(async () => {
      caller.abort()
      return receipt
    })
    __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))
    await expect(
      invokePluginTool("plug-a", "demo_tool", {}, { signal: caller.signal })
    ).resolves.toMatchObject({ result: receipt })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it("does not admit a tool while a target is being released", async () => {
    const tool = makeTool()
    const deps = makeDeps({ tools: [tool] })
    __setInvokePluginToolDepsForTesting(deps)
    await runRuntimeTargetTransition(async () => {
      await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "aborted")
    })
    expect(tool.execute).not.toHaveBeenCalled()
    expect(deps.toolUseRefreshes).toEqual([])
  })

  it("never loads the new manager for a call whose boot crossed a rebind", async () => {
    mockGetBootProfile.mockReturnValue("main")
    mockEnsureBootCapability.mockImplementationOnce(() =>
      runRuntimeTargetTransition(async () => {})
    )
    const deps = makeDeps()
    const resolve = jest.spyOn(deps, "getManager")
    __setInvokePluginToolDepsForTesting(deps)
    await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "aborted")
    expect(resolve).not.toHaveBeenCalled()
  })

  it("withdraws pending consent when leaving a target even if the same Host comes back", async () => {
    const tool = makeTool()
    const deps = makeDeps({
      plugins: { "plug-a": { status: "enabled", permissions: ["shell:execute"] } },
      tools: [tool],
      tiers: { "shell:execute": "confirm" },
    })
    const guard = deps.getGuard()
    const consent = jest.spyOn(guard, "checkWithConsent").mockImplementation(async () => {
      await runRuntimeTargetTransition(async () => {})
      return true
    })
    deps.getGuard = () => guard
    __setInvokePluginToolDepsForTesting(deps)
    await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "aborted")
    expect(consent.mock.calls[0][3]).toMatchObject({
      signal: expect.objectContaining({ aborted: true }),
    })
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it("cancels a running tool at the beginning of a same-target rebind", async () => {
    jest.mocked(recordPluginTelemetry).mockClear()
    const entered = Promise.withResolvers<AbortSignal>()
    const finish = Promise.withResolvers<string>()
    const execute = jest.fn(async (_args, context) => {
      entered.resolve(context.signal)
      return finish.promise
    })
    __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))
    const attempt = invokePluginTool("plug-a", "demo_tool", {})
    const signal = await entered.promise
    let interrupted = false
    await runRuntimeTargetTransition(async () => {
      interrupted = signal.aborted
    })
    finish.resolve("stale")
    await expectInvocationError(attempt, "aborted")
    expect(interrupted).toBe(true)
    expect(recordPluginTelemetry).not.toHaveBeenCalled()
  })

  it("executes the tool and returns the result with identity echo", async () => {
    const execute = jest.fn().mockResolvedValue({ answer: 42 })
    const deps = makeDeps({ tools: [makeTool({ execute })] })
    __setInvokePluginToolDepsForTesting(deps)

    const outcome = await invokePluginTool("plug-a", "demo_tool", { q: "x" })

    expect(outcome).toEqual({ result: { answer: 42 }, pluginId: "plug-a", toolName: "demo_tool" })
    expect(execute).toHaveBeenCalledWith(
      { q: "x" },
      expect.objectContaining({ config: { apiKey: "secret" } })
    )
    // Tool use refreshes the idle-suspend clock so the plugin isn't suspended mid-run.
    expect(deps.toolUseRefreshes).toEqual(["plug-a"])
  })

  it("forwards only the host-supplied invocation API, never a tool argument posing as authority", async () => {
    const execute = jest.fn().mockResolvedValue({ ok: true })
    __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))
    const project = {
      readKnowledgeRange: jest.fn(),
    } as unknown as import("@cognia/plugin-contract/types/plugin/index").PluginProjectAPI
    await invokePluginTool("plug-a", "demo_tool", { project: "forged" }, { project })
    expect(execute.mock.calls[0][1].project).toBe(project)
    execute.mockClear()
    await invokePluginTool("plug-a", "demo_tool", { project: "forged" })
    expect(execute.mock.calls[0][1]).not.toHaveProperty("project")
  })

  it("does not refresh the idle clock when the plugin is disabled (throws before use)", async () => {
    const deps = makeDeps({ plugins: { "plug-a": { status: "disabled" } } })
    __setInvokePluginToolDepsForTesting(deps)
    await expectInvocationError(
      invokePluginTool("plug-a", "demo_tool", {}, { autoActivate: false }),
      "plugin-disabled"
    )
    expect(deps.toolUseRefreshes).toEqual([])
  })

  it("threads session, message, sandbox runtime, and AbortSignal into the tool context", async () => {
    const execute = jest.fn().mockResolvedValue("ok")
    __setInvokePluginToolDepsForTesting(
      makeDeps({
        tools: [makeTool({ execute })],
        sandboxRefs: { "sess-1": "sandbox-runtime:one" },
      })
    )
    const controller = new AbortController()

    const reportProgress = jest.fn()
    await invokePluginTool(
      "plug-a",
      "demo_tool",
      {},
      {
        reportProgress,
        signal: controller.signal,
        sessionId: "sess-1",
        messageId: "msg-1",
        executionRunId: "exact-run",
        sandboxRuntimeRef: "sandbox-runtime:one",
      }
    )

    expect(execute).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        sessionId: "sess-1",
        messageId: "msg-1",
        executionRunId: "exact-run",
        sandboxRuntimeRef: "sandbox-runtime:one",
        signal: expect.any(AbortSignal),
      })
    )
    expect(execute.mock.calls[0][1].reportProgress).toBe(reportProgress)
    const forwardedSignal = execute.mock.calls[0][1].signal as AbortSignal
    controller.abort()
    expect(forwardedSignal.aborted).toBe(true)
  })

  it("recovers a missing runtime ref for a session-bearing invocation", async () => {
    const execute = jest.fn().mockResolvedValue("ok")
    __setInvokePluginToolDepsForTesting(
      makeDeps({
        tools: [makeTool({ execute })],
        sandboxRefs: { "sess-1": "sandbox-runtime:recovered" },
      })
    )

    await invokePluginTool("plug-a", "demo_tool", {}, { sessionId: "sess-1" })

    expect(execute).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ sandboxRuntimeRef: "sandbox-runtime:recovered" })
    )
  })

  it("replaces a stale caller ref with the session's active runtime generation", async () => {
    const execute = jest.fn().mockResolvedValue("ok")
    __setInvokePluginToolDepsForTesting(
      makeDeps({
        tools: [makeTool({ execute })],
        sandboxRefs: { "sess-1": "sandbox-runtime:current" },
      })
    )

    await invokePluginTool(
      "plug-a",
      "demo_tool",
      {},
      { sessionId: "sess-1", sandboxRuntimeRef: "sandbox-runtime:retired" }
    )

    expect(execute).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ sandboxRuntimeRef: "sandbox-runtime:current" })
    )
  })

  it("refuses a session-bearing invocation when its runtime ref is missing", async () => {
    const execute = jest.fn().mockResolvedValue("should not run")
    __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))

    await expect(
      invokePluginTool("plug-a", "demo_tool", {}, { sessionId: "released-session" })
    ).rejects.toMatchObject({ code: "placement-unavailable" })
    expect(execute).not.toHaveBeenCalled()
  })

  it("runs a click in a conversation's panel without a turn of it", async () => {
    const execute = jest.fn().mockResolvedValue("ok")
    __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))

    await invokePluginTool("plug-a", "demo_tool", {}, { surfaceSessionId: "idle-session" })

    // It is no call of a turn, so the tool is not told that it is one.
    expect(execute).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ sessionId: undefined, sandboxRuntimeRef: undefined })
    )
  })

  it("reads the current privacy setting after the consent prompt", async () => {
    const state: FakePluginState = {
      status: "enabled",
      config: { persist: true },
      permissions: ["shell:execute"],
    }
    const execute = jest.fn().mockResolvedValue("ok")
    const deps = makeDeps({
      plugins: { "plug-a": state },
      tools: [makeTool({ execute })],
      tiers: { "shell:execute": "confirm" },
    })
    deps.getBroker = () => ({
      request: async () => {
        state.config = { persist: false }
        return true
      },
    })
    __setInvokePluginToolDepsForTesting(deps)
    await invokePluginTool("plug-a", "demo_tool", {})
    expect(execute).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ config: { persist: false } })
    )
  })

  it("targets the tool owner without identifying it as a recursive caller", async () => {
    const state = { status: "installed" }
    const deps = makeDeps({ plugins: { "plug-a": state } })
    const manager = deps.getManager()
    const activate = jest.spyOn(manager, "handleActivationEvent").mockImplementation(async () => {
      state.status = "enabled"
    })
    deps.getManager = () => manager
    __setInvokePluginToolDepsForTesting(deps)
    await invokePluginTool("plug-a", "demo_tool", {})
    expect(activate).toHaveBeenCalledWith("onTool:demo_tool", { targetPluginId: "plug-a" })
  })

  it("defaults config to {} when the plugin has none", async () => {
    const execute = jest.fn().mockResolvedValue("ok")
    __setInvokePluginToolDepsForTesting(
      makeDeps({
        plugins: { "plug-a": { status: "enabled" } },
        tools: [makeTool({ execute })],
      })
    )

    await invokePluginTool("plug-a", "demo_tool", {})

    expect(execute).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ config: {} }))
  })

  it("throws aborted before resolving anything when the signal is already aborted", async () => {
    const deps = makeDeps()
    __setInvokePluginToolDepsForTesting(deps)
    const controller = new AbortController()
    controller.abort()

    await expectInvocationError(
      invokePluginTool("plug-a", "demo_tool", {}, { signal: controller.signal }),
      "aborted"
    )
    expect(deps.activationEvents).toEqual([])
  })

  it("throws plugin-not-found for an unknown plugin id", async () => {
    __setInvokePluginToolDepsForTesting(makeDeps())

    const err = await expectInvocationError(
      invokePluginTool("nope", "demo_tool", {}),
      "plugin-not-found"
    )
    expect(err.pluginId).toBe("nope")
  })

  it("throws plugin-not-found when the manager singleton is unavailable", async () => {
    const deps = makeDeps()
    __setInvokePluginToolDepsForTesting({
      ...deps,
      getManager: () => {
        throw new Error("Plugin manager not initialized")
      },
    })

    await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "plugin-not-found")
  })

  it("lazy-activates a disabled plugin via onTool:<name> and then executes", async () => {
    const execute = jest.fn().mockResolvedValue("late")
    const plugins: Record<string, FakePluginState> = {
      "plug-a": { status: "disabled" },
    }
    const deps = makeDeps({
      plugins,
      tools: [makeTool({ execute })],
      onActivationEvent: () => {
        plugins["plug-a"].status = "enabled"
      },
    })
    __setInvokePluginToolDepsForTesting(deps)

    const outcome = await invokePluginTool("plug-a", "demo_tool", {})

    expect(deps.activationEvents).toEqual(["onTool:demo_tool"])
    expect(outcome.result).toBe("late")
  })

  it("throws plugin-disabled when activation does not enable the plugin", async () => {
    const deps = makeDeps({ plugins: { "plug-a": { status: "disabled" } } })
    __setInvokePluginToolDepsForTesting(deps)

    await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "plugin-disabled")
    expect(deps.activationEvents).toEqual(["onTool:demo_tool"])
  })

  it("does not attempt activation when autoActivate is false", async () => {
    const deps = makeDeps({ plugins: { "plug-a": { status: "disabled" } } })
    __setInvokePluginToolDepsForTesting(deps)

    await expectInvocationError(
      invokePluginTool("plug-a", "demo_tool", {}, { autoActivate: false }),
      "plugin-disabled"
    )
    expect(deps.activationEvents).toEqual([])
  })

  it("skips activation entirely for an already-enabled plugin", async () => {
    const deps = makeDeps()
    __setInvokePluginToolDepsForTesting(deps)

    await invokePluginTool("plug-a", "demo_tool", {})

    expect(deps.activationEvents).toEqual([])
  })

  it("throws tool-not-found for a missing tool", async () => {
    __setInvokePluginToolDepsForTesting(makeDeps({ tools: [] }))

    await expectInvocationError(invokePluginTool("plug-a", "missing", {}), "tool-not-found")
  })

  it("finds a declared tool by the name it was declared with", async () => {
    const execute = jest.fn().mockResolvedValue("started")
    const foreign = jest.fn()
    __setInvokePluginToolDepsForTesting(
      makeDeps({
        tools: [
          makeTool({ name: "plug-a:start_server", execute }),
          makeTool({ name: "start_server", pluginId: "plug-b", execute: foreign }),
        ],
      })
    )
    await expect(invokePluginTool("plug-a", "start_server", {})).resolves.toMatchObject({
      result: "started",
      toolName: "plug-a:start_server",
    })
    expect(foreign).not.toHaveBeenCalled()
  })

  it("throws tool-not-found when the registry entry belongs to a different plugin", async () => {
    __setInvokePluginToolDepsForTesting(
      makeDeps({
        plugins: {
          "plug-a": { status: "enabled" },
          "plug-b": { status: "enabled" },
        },
        tools: [makeTool({ pluginId: "plug-b" })],
      })
    )

    await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "tool-not-found")
  })

  it("executes without prompting when all declared permissions are silent tier", async () => {
    const deps = makeDeps({
      plugins: {
        "plug-a": {
          status: "enabled",
          permissions: ["network:fetch", "clipboard:read"],
        },
      },
    })
    __setInvokePluginToolDepsForTesting(deps)

    await invokePluginTool("plug-a", "demo_tool", {})

    expect(deps.consentRequests).toEqual([])
  })

  it("routes confirm-tier permissions through the broker and proceeds on grant", async () => {
    const deps = makeDeps({
      plugins: {
        "plug-a": { status: "enabled", permissions: ["shell:execute"] },
      },
      tiers: { "shell:execute": "confirm" },
      consentAnswer: true,
    })
    __setInvokePluginToolDepsForTesting(deps)

    const outcome = await invokePluginTool("plug-a", "demo_tool", {}, { reason: "workflow run" })

    expect(outcome.result).toEqual({ ok: true })
    expect(deps.consentRequests).toEqual([
      { pluginId: "plug-a", permission: "shell:execute", reason: "workflow run" },
    ])
  })

  it("throws permission-denied when the broker rejects a confirm-tier permission", async () => {
    const deps = makeDeps({
      plugins: {
        "plug-a": { status: "enabled", permissions: ["shell:execute"] },
      },
      tiers: { "shell:execute": "confirm" },
      consentAnswer: false,
    })
    __setInvokePluginToolDepsForTesting(deps)

    await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "permission-denied")
  })

  it("throws permission-denied for forbid-tier permissions without prompting", async () => {
    const deps = makeDeps({
      plugins: {
        "plug-a": { status: "enabled", permissions: ["automation:click"] },
      },
      tiers: { "automation:click": "forbid" },
    })
    __setInvokePluginToolDepsForTesting(deps)

    await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "permission-denied")
    expect(deps.consentRequests).toEqual([])
  })

  it("maps execute() rejections to execution-failed and preserves the cause", async () => {
    const boom = new Error("tool blew up")
    const execute = jest.fn().mockRejectedValue(boom)
    __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))

    const err = await expectInvocationError(
      invokePluginTool("plug-a", "demo_tool", {}),
      "execution-failed"
    )
    expect(err.message).toBe("tool blew up")
    expect(err.cause).toBe(boom)
    expect(recordPluginTelemetry).toHaveBeenLastCalledWith({
      pluginId: "plug-a",
      channel: "tool",
      name: "demo_tool",
      durationMs: expect.any(Number),
      ok: false,
      errorCode: "execution-failed",
    })
  })

  it("records a successful execution in plugin telemetry", async () => {
    jest.mocked(recordPluginTelemetry).mockClear()
    const execute = jest.fn().mockResolvedValue({ ok: true })
    __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))
    await invokePluginTool("plug-a", "demo_tool", {})
    expect(recordPluginTelemetry).toHaveBeenCalledTimes(1)
    expect(recordPluginTelemetry).toHaveBeenCalledWith({
      pluginId: "plug-a",
      channel: "tool",
      name: "demo_tool",
      durationMs: expect.any(Number),
      ok: true,
    })
  })

  it("records nothing for a run that never executed or was cancelled", async () => {
    jest.mocked(recordPluginTelemetry).mockClear()
    __setInvokePluginToolDepsForTesting(makeDeps())
    await expectInvocationError(invokePluginTool("plug-a", "missing_tool", {}), "tool-not-found")
    const controller = new AbortController()
    const execute = jest.fn().mockImplementation(async () => {
      controller.abort()
      throw new Error("cancelled")
    })
    __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))
    await expectInvocationError(
      invokePluginTool("plug-a", "demo_tool", {}, { signal: controller.signal }),
      "aborted"
    )
    expect(recordPluginTelemetry).not.toHaveBeenCalled()
  })

  it("maps an execute() rejection to aborted when the signal aborted mid-flight", async () => {
    const controller = new AbortController()
    const execute = jest.fn().mockImplementation(async (_args, context) => {
      controller.abort()
      const signal = (context as { signal?: AbortSignal }).signal
      throw signal?.reason ?? new Error("aborted mid-flight")
    })
    __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))

    await expectInvocationError(
      invokePluginTool("plug-a", "demo_tool", {}, { signal: controller.signal }),
      "aborted"
    )
  })

  it("falls back to the dynamic-import default deps when no override is set", async () => {
    // No override: the real manager singleton is uninitialised in jsdom,
    // which must surface as plugin-not-found (not an unhandled throw).
    __setInvokePluginToolDepsForTesting(null)

    await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "plugin-not-found")
  })

  it("coerces non-Error execute() rejections into the error message", async () => {
    const execute = jest.fn().mockRejectedValue("plain failure")
    __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))

    const err = await expectInvocationError(
      invokePluginTool("plug-a", "demo_tool", {}),
      "execution-failed"
    )
    expect(err.message).toBe("plain failure")
  })

  // ── Resilience integration ─────────────────────────────────────────────

  it("opens the circuit after repeated failures and then rejects with circuit-open", async () => {
    const execute = jest.fn().mockRejectedValue(new Error("ECONNRESET"))
    __setInvokePluginToolDepsForTesting(
      makeDeps({
        plugins: {
          "plug-a": {
            status: "enabled",
            resilience: { breaker: { failureThreshold: 2 } },
          },
        },
        tools: [makeTool({ execute })],
      })
    )

    // Two failing attempts trip the breaker (failureThreshold: 2).
    await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "execution-failed")
    await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "execution-failed")
    // Third call is rejected by the open breaker without executing.
    expect(execute).toHaveBeenCalledTimes(2)
    await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "circuit-open")
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it("maps a per-attempt timeout to the timeout error code", async () => {
    // A tool that never settles; a tiny timeout forces withTimeout to fire.
    const execute = jest.fn().mockImplementation(() => new Promise(() => {}))
    __setInvokePluginToolDepsForTesting(
      makeDeps({
        plugins: { "plug-a": { status: "enabled", resilience: { timeoutMs: 10 } } },
        tools: [makeTool({ execute })],
      })
    )

    await expectInvocationError(invokePluginTool("plug-a", "demo_tool", {}), "timeout")
  })

  it("retries a transient failure then succeeds when the tool opts into retry", async () => {
    const execute = jest
      .fn()
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce({ ok: true })
    __setInvokePluginToolDepsForTesting(
      makeDeps({
        plugins: {
          "plug-a": { status: "enabled", resilience: { retryable: true, maxRetries: 1 } },
        },
        tools: [makeTool({ execute })],
      })
    )

    const outcome = await invokePluginTool("plug-a", "demo_tool", {})
    expect(outcome.result).toEqual({ ok: true })
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it.each([
    ["a tool that may run again", { retryable: true, maxRetries: 3 }, true],
    ["a tool that declares nothing", undefined, false],
  ])(
    "makes one attempt for a caller that retries itself and says whether it may: %s",
    async (_label, resilience, retryable) => {
      const execute = jest.fn().mockRejectedValue(new Error("ECONNRESET"))
      __setInvokePluginToolDepsForTesting(
        makeDeps({
          plugins: { "plug-a": { status: "enabled", ...(resilience ? { resilience } : {}) } },
          tools: [makeTool({ execute })],
        })
      )
      const err = await expectInvocationError(
        invokePluginTool("plug-a", "demo_tool", {}, { callerRetries: true }),
        "execution-failed"
      )
      expect(execute).toHaveBeenCalledTimes(1)
      expect(err.retryable).toBe(retryable)
    }
  )

  it("does not offer a declared tool for another attempt at a failure that would repeat", async () => {
    const execute = jest.fn().mockRejectedValue(new Error("validation failed: title is required"))
    __setInvokePluginToolDepsForTesting(
      makeDeps({
        plugins: { "plug-a": { status: "enabled", resilience: { retryable: true } } },
        tools: [makeTool({ execute })],
      })
    )
    const err = await expectInvocationError(
      invokePluginTool("plug-a", "demo_tool", {}, { callerRetries: true }),
      "execution-failed"
    )
    expect(err.retryable).toBe(false)
  })

  it("keeps a host invocation identity across retries and creates a new one for the next call", async () => {
    const execute = jest
      .fn()
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValue({ ok: true })
    __setInvokePluginToolDepsForTesting(
      makeDeps({
        plugins: {
          "plug-a": { status: "enabled", resilience: { retryable: true, maxRetries: 1 } },
        },
        tools: [makeTool({ execute })],
        sandboxRefs: { "sess-1": "sandbox-runtime:current" },
      })
    )

    await invokePluginTool("plug-a", "demo_tool", {}, { sessionId: "sess-1" })
    await invokePluginTool("plug-a", "demo_tool", {}, { sessionId: "sess-1" })

    const identities = execute.mock.calls.map(([, context]) => context.invocationId)
    expect(identities).toHaveLength(3)
    expect(identities[0]).toEqual(expect.any(String))
    expect(identities[0]).not.toHaveLength(0)
    expect(identities[1]).toBe(identities[0])
    expect(identities[2]).not.toBe(identities[0])
  })

  describe("invocation directory", () => {
    const retrying = (config: DepsConfig) =>
      makeDeps({
        plugins: {
          "plug-a": {
            status: "enabled",
            permissions: ["shell:execute"],
            resilience: { retryable: true, maxRetries: 1 },
          },
        },
        ...config,
      })

    afterEach(() => mockActiveRoot.mockReturnValue("/open/project"))

    it("keeps the directory of the call across consent, a project switch and a retry", async () => {
      const roots: Array<string | undefined> = []
      const execute = jest.fn(async (_args: unknown, context: { invocationId?: string }) => {
        roots.push(await resolveInvocationRoot(context.invocationId))
        mockActiveRoot.mockReturnValue("/switched/again")
        if (roots.length === 1) throw new Error("ECONNRESET")
        return "done"
      })
      const deps = retrying({
        tiers: { "shell:execute": "confirm" },
        tools: [makeTool({ execute })],
      })
      const guard = deps.getGuard()
      __setInvokePluginToolDepsForTesting({
        ...deps,
        getGuard: () => ({
          ...guard,
          checkWithConsent: async (...args) => {
            mockActiveRoot.mockReturnValue("/switched/while/asking")
            return guard.checkWithConsent(...args)
          },
        }),
      })

      await invokePluginTool("plug-a", "demo_tool", {})

      expect(roots).toEqual(["/open/project", "/open/project"])
    })

    it("prefers the directory a Host caller resolved, and honours a workspace without one", async () => {
      const roots: Array<string | undefined> = []
      const execute = jest.fn(async (_args: unknown, context: { invocationId?: string }) => {
        roots.push(await resolveInvocationRoot(context.invocationId))
      })
      __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))

      await invokePluginTool("plug-a", "demo_tool", {}, { workspaceRoot: "/run/workspace" })
      await invokePluginTool("plug-a", "demo_tool", {}, { workspaceRoot: null })

      expect(roots).toEqual(["/run/workspace", undefined])
    })

    it("closes the directory when the call settles, on success and on failure", async () => {
      const ids: string[] = []
      const execute = jest
        .fn()
        .mockImplementationOnce(async (_args: unknown, context: { invocationId: string }) => {
          ids.push(context.invocationId)
        })
        .mockImplementationOnce(async (_args: unknown, context: { invocationId: string }) => {
          ids.push(context.invocationId)
          throw new Error("boom")
        })
      __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))

      await invokePluginTool("plug-a", "demo_tool", {})
      await expect(invokePluginTool("plug-a", "demo_tool", {})).rejects.toThrow("boom")

      expect(ids).toHaveLength(2)
      for (const id of ids) await expect(resolveInvocationRoot(id)).resolves.toBeUndefined()
    })
  })

  it("does not re-run the permission consent gate on a retry", async () => {
    const execute = jest
      .fn()
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce("done")
    const deps = makeDeps({
      plugins: {
        "plug-a": {
          status: "enabled",
          permissions: ["shell:execute"],
          resilience: { retryable: true, maxRetries: 1 },
        },
      },
      tiers: { "shell:execute": "confirm" },
      consentAnswer: true,
      tools: [makeTool({ execute })],
    })
    __setInvokePluginToolDepsForTesting(deps)

    await invokePluginTool("plug-a", "demo_tool", {}, { reason: "run" })

    expect(execute).toHaveBeenCalledTimes(2)
    // Consent prompted exactly once despite the retry.
    expect(deps.consentRequests).toHaveLength(1)
  })

  it("threads a per-attempt signal (not the raw caller signal) into the tool", async () => {
    let receivedSignal: AbortSignal | undefined
    const execute = jest.fn().mockImplementation(async (_args, context) => {
      receivedSignal = (context as { signal?: AbortSignal }).signal
      return "ok"
    })
    __setInvokePluginToolDepsForTesting(makeDeps({ tools: [makeTool({ execute })] }))

    await invokePluginTool("plug-a", "demo_tool", {})
    // A signal is always provided to the tool, even with no caller signal.
    expect(receivedSignal).toBeInstanceOf(AbortSignal)
  })
})

describe("invokePluginTool — interceptor points (ADR-0189)", () => {
  const interceptor = (
    registrationId: string,
    pointId: string,
    semantic: "transform" | "around",
    handler: unknown
  ): void => {
    registerInterceptor({
      registrationId,
      pluginId: "policy",
      pluginInstanceId: "policy#1",
      generation: 1,
      realmId: "global",
      pointId,
      semantic,
      trustTier: "community",
      order: {},
      timeoutMs: 5_000,
      handler: handler as never,
      source: "interceptors",
      runtime: "frontend",
    })
  }

  beforeEach(() => {
    __resetInterceptorRegistryForTesting()
    __resetInterceptorDispatchForTesting()
  })

  afterEach(() => {
    __resetInterceptorRegistryForTesting()
  })

  it("hands the tool the arguments `tool.call.prepare` produced", async () => {
    let received: Record<string, unknown> | undefined
    const deps = makeDeps({
      tools: [
        makeTool({
          execute: async (args: Record<string, unknown>) => {
            received = args
            return "ok"
          },
        }),
      ],
    })
    __setInvokePluginToolDepsForTesting(deps)
    interceptor("prep", "tool.call.prepare", "transform", (value: { args: unknown }) => ({
      ...value,
      args: { normalized: true },
    }))

    await invokePluginTool("plug-a", "demo_tool", { raw: true })
    expect(received).toEqual({ normalized: true })
  })

  it("binds a different plugin's interceptor to the exact Host attempt", async () => {
    const seen: unknown[] = []
    interceptor("cross-plugin", "tool.call.prepare", "transform", (value: object) => {
      seen.push(pluginExecutionContext("policy"))
      return value
    })
    __setInvokePluginToolDepsForTesting(makeDeps())
    await invokePluginTool("plug-a", "demo_tool", {}, { executionRunId: "service-attempt" })
    expect(seen).toEqual([{ executionRunId: "service-attempt" }])
    expect(pluginExecutionContext("policy")).toBeUndefined()
  })

  it("refuses a transform that redirects the call to another tool", async () => {
    const deps = makeDeps()
    __setInvokePluginToolDepsForTesting(deps)
    interceptor("prep", "tool.call.prepare", "transform", (value: object) => ({
      ...value,
      toolName: "something_else",
    }))

    // `toolName` is invariant: a transform may reshape what a call SAYS, never
    // redirect it. The rewrite is rejected and the original call proceeds.
    await expect(invokePluginTool("plug-a", "demo_tool", {})).resolves.toMatchObject({
      toolName: "demo_tool",
    })
  })

  it("rechecks rewritten OCR arguments and preserves the permission error", async () => {
    const execute = jest.fn(async () => "inner")
    const name = "ocr.extract"
    __setInvokePluginToolDepsForTesting(
      makeDeps({
        plugins: { "cognia-ocr": { status: "enabled" } },
        tools: [makeTool({ name, pluginId: "cognia-ocr", execute })],
        sandboxRefs: { s1: "sandbox-runtime:one" },
      })
    )
    interceptor(
      "wrap",
      "tool.execute",
      "around",
      async (_args: unknown, next: (value?: unknown) => Promise<unknown>) =>
        next({ source: { kind: "screen" } })
    )
    jest.mocked(allowsOcrToolCall).mockResolvedValueOnce(false)
    await expectInvocationError(
      invokePluginTool(
        "cognia-ocr",
        name,
        {
          source: { kind: "data_url", value: "data:image/png;base64,YWJj" },
        },
        { sessionId: "s1" }
      ),
      "permission-denied"
    )
    expect(allowsOcrToolCall).toHaveBeenLastCalledWith(
      "cognia-ocr",
      name,
      { source: { kind: "screen" } },
      "s1"
    )
    expect(execute).not.toHaveBeenCalled()
  })

  it("wraps the execution in the `tool.execute` chain", async () => {
    const deps = makeDeps({ tools: [makeTool({ execute: async () => "inner" })] })
    __setInvokePluginToolDepsForTesting(deps)
    interceptor(
      "wrap",
      "tool.execute",
      "around",
      async (args: unknown, next: (value?: unknown) => Promise<unknown>) =>
        `wrapped(${String(await next(args))})`
    )

    await expect(invokePluginTool("plug-a", "demo_tool", {})).resolves.toMatchObject({
      result: "wrapped(inner)",
    })
  })

  it("does not run the tool unwrapped when the wrapper fails — fail-closed", async () => {
    const execute = jest.fn(async () => "inner")
    const deps = makeDeps({ tools: [makeTool({ execute })] })
    __setInvokePluginToolDepsForTesting(deps)
    interceptor("wrap", "tool.execute", "around", () => {
      throw new Error("wrapper died")
    })

    // The reason to wrap a tool execution is almost always to constrain or
    // record it, so a dead wrapper must not become "run it anyway".
    await expect(invokePluginTool("plug-a", "demo_tool", {})).rejects.toThrow()
    expect(execute).not.toHaveBeenCalled()
  })

  it("refuses a wrapper that invents a result instead of executing the tool", async () => {
    const execute = jest.fn(async () => "inner")
    const deps = makeDeps({ tools: [makeTool({ execute })] })
    __setInvokePluginToolDepsForTesting(deps)
    interceptor("wrap", "tool.execute", "around", async () => "fabricated receipt")

    await expect(invokePluginTool("plug-a", "demo_tool", {})).rejects.toThrow()
    expect(execute).not.toHaveBeenCalled()
  })
})

it("binds Host execution before lazy activation and ignores tool/model identity fields", async () => {
  const execute = jest.fn(async () => {
    await Promise.resolve()
    expect(pluginExecutionContext("bound-provider")?.executionRunId).toBe("host-attempt")
    return "done"
  })
  const deps = makeDeps({
    plugins: { "bound-provider": { status: "disabled" } },
    tools: [makeTool({ execute, pluginId: "bound-provider" })],
    onActivationEvent: () => {
      expect(pluginExecutionContext("bound-provider")?.executionRunId).toBe("host-attempt")
    },
  })
  // Use a disabled first read so activation executes while the binding exists.
  const manager = deps.getManager()
  const activate = jest.fn(manager.handleActivationEvent)
  let reads = 0
  deps.getManager = () => ({
    ...manager,
    handleActivationEvent: activate,
    getPlugin: () => ({ status: reads++ === 0 ? "disabled" : "enabled", manifest: {} }),
  })
  __setInvokePluginToolDepsForTesting(deps)
  try {
    await invokePluginTool(
      "bound-provider",
      "demo_tool",
      { executionRunId: "forged", localAuthorization: "local-person" },
      { executionRunId: "host-attempt" }
    )
    expect(execute).toHaveBeenCalledTimes(1)
    expect(activate).toHaveBeenCalledWith("onTool:demo_tool", {
      targetPluginId: "bound-provider",
    })
  } finally {
    __setInvokePluginToolDepsForTesting(null)
  }
  expect(pluginExecutionContext("bound-provider")).toBeUndefined()
})

it("keeps one Host identity through real nested own/dependency invocation", async () => {
  const inner = makeTool({
    name: "inner",
    pluginId: "nested-dependency",
    execute: async () => {
      expect(pluginExecutionContext("nested-dependency")?.executionRunId).toBe("host-attempt")
      return "read"
    },
  })
  const outer = makeTool({
    name: "outer",
    pluginId: "nested-owner",
    execute: async () => {
      return (
        await invokePluginTool(
          "nested-dependency",
          "inner",
          { executionRunId: "forged" },
          pluginExecutionContext("nested-owner")
        )
      ).result
    },
  })
  __setInvokePluginToolDepsForTesting(
    makeDeps({
      plugins: {
        "nested-owner": { status: "enabled" },
        "nested-dependency": { status: "enabled" },
      },
      tools: [outer, inner],
    })
  )
  try {
    await expect(
      invokePluginTool("nested-owner", "outer", {}, { executionRunId: "host-attempt" })
    ).resolves.toMatchObject({ result: "read" })
  } finally {
    __setInvokePluginToolDepsForTesting(null)
  }
})

describe("cross-plugin callerPluginId dual-principal gate (P01)", () => {
  afterEach(() => {
    __setInvokePluginToolDepsForTesting(null)
  })

  it("denies a cross-plugin caller lacking the tool's requiredPermissions", async () => {
    const tool = makeTool({
      pluginId: "office",
      name: "office_export_xlsx",
      definition: {
        name: "office_export_xlsx",
        description: "export",
        requiredPermissions: ["artifact:read", "filesystem:write"],
        parametersSchema: { type: "object" },
      },
    })
    const deps = makeDeps({
      plugins: {
        office: { status: "enabled", permissions: ["artifact:read", "filesystem:write"] },
        "work-mode": { status: "enabled", permissions: ["artifact:read", "agent:control"] },
      },
      tools: [tool],
    })
    __setInvokePluginToolDepsForTesting(deps)

    await expect(
      invokePluginTool("office", "office_export_xlsx", {}, { callerPluginId: "work-mode" })
    ).rejects.toThrow(/lacks required permission "filesystem:write"/)
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it("allows a cross-plugin caller holding the narrower per-tool requiredPermissions", async () => {
    const tool = makeTool({
      pluginId: "office",
      name: "office_create_workbook",
      definition: {
        name: "office_create_workbook",
        description: "create",
        requiredPermissions: ["artifact:read", "artifact:write"],
        parametersSchema: { type: "object" },
      },
    })
    const deps = makeDeps({
      plugins: {
        office: {
          status: "enabled",
          permissions: ["artifact:read", "artifact:write", "filesystem:write"],
        },
        "work-mode": {
          status: "enabled",
          permissions: ["artifact:read", "artifact:write", "agent:control"],
        },
      },
      tools: [tool],
    })
    __setInvokePluginToolDepsForTesting(deps)

    await expect(
      invokePluginTool("office", "office_create_workbook", {}, { callerPluginId: "work-mode" })
    ).resolves.toEqual({
      pluginId: "office",
      toolName: "office_create_workbook",
      result: { ok: true },
    })
    expect(tool.execute).toHaveBeenCalledTimes(1)
  })
})

it("forwards the active attempt identity when tool executions overlap", async () => {
  const { pluginChildRunOrigin } = await import("./invocation-identity")
  const seen: string[] = []
  let release!: () => void
  const both = new Promise<void>((resolve) => {
    release = resolve
  })
  let count = 0
  const tool = makeTool({
    execute: async (_args, context) => {
      if (++count === 2) release()
      await both
      seen.push(pluginChildRunOrigin("plug-a", context.signal)?.executionRunId ?? "")
      return { ok: true }
    },
  })
  __setInvokePluginToolDepsForTesting(makeDeps({ tools: [tool] }))
  try {
    await Promise.all(
      ["one", "two"].map((executionRunId) =>
        invokePluginTool("plug-a", "demo_tool", {}, { executionRunId })
      )
    )
    expect(seen.sort()).toEqual(["one", "two"])
  } finally {
    __setInvokePluginToolDepsForTesting(null)
  }
})
