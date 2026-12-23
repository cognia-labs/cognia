import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"

jest.mock("@/lib/claude/plugin-tool-dispatch-bridge", () => ({
  abortPluginToolCallsForSession: (...args: unknown[]) =>
    jest
      .requireActual("@/lib/claude/plugin-tool-dispatch-bridge")
      .abortPluginToolCallsForSession(...args),
  subscribePluginToolDispatchBridge: (...args: unknown[]) =>
    jest
      .requireActual("@/lib/claude/plugin-tool-dispatch-bridge")
      .subscribePluginToolDispatchBridge(...args),
}))

jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  ...jest.requireActual("@/lib/ai/agent/execution/sidecar-client"),
  sessionControl: jest.fn(
    jest.requireActual("@/lib/ai/agent/execution/sidecar-client").sessionControl
  ),
  steerSession: jest.fn(async () => ({ accepted: true })),
}))

jest.mock("@/lib/squads/workers/remote-worker-policy", () => ({
  ...jest.requireActual("@/lib/squads/workers/remote-worker-policy"),
  resolveRemoteWorkerOptions: jest.fn(
    jest.requireActual("@/lib/squads/workers/remote-worker-policy").resolveRemoteWorkerOptions
  ),
}))
import { resolveRemoteWorkerOptions } from "@/lib/squads/workers/remote-worker-policy"

const mockCreateRecordingProxy = jest.fn()
jest.mock("../../eval/replay/recording-proxy", () => ({
  ...jest.requireActual("../../eval/replay/recording-proxy"),
  createRecordingProxy: (...args: unknown[]) => mockCreateRecordingProxy(...args),
}))

jest.mock("../configured-plugin-tool-handle", () => ({
  makeConfiguredCliPluginToolHandle: jest.fn(() => jest.fn(async () => ({ result: "ok" }))),
}))

import type { AgentEventEnvelope } from "@cognia/agent-config-types/agent-execution"
import { computeSequenceDigest } from "@cognia/agent-config-types/canonical-session"
import type {
  PluginToolExecRequest,
  PluginToolExecResponse,
} from "@/lib/plugin/bridge/agent-tool-types"
import { computeToolSchemaDigest } from "@/packages/agent/src/agent-definition"
import { contentDigest } from "@/packages/agent/src/digest"
import type { PluginTool } from "@cognia/plugin-contract/types/plugin/index"
import { sandboxSessionRuntime } from "@/lib/sandbox/session-runtime"
import type { UnifiedTurnParams, UnifiedTurnResult } from "../runtime/unified-runtime"

import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"
import { createAgentRuntimeService } from "./runtime-service"
import * as claudeIpc from "@/lib/ai/agent/execution/sidecar-client"
import type { AgentRpcServiceContext } from "./server"
import { createAgentRpcServer } from "./server"
import type { RecordingProxy, RecordedFixture } from "../../eval/replay/recording-proxy"

function recordingProxyFixture() {
  const snapshot: RecordedFixture = {
    tapes: [
      {
        schemaVersion: 1,
        tapeId: "live-tape",
        match: { actorRef: "actor-root", purpose: "turn", requestDigest: "sha256:request" },
        behavior: { kind: "stream", chunksRef: "chunks-1" },
        synthetic: false,
      },
    ],
    assets: { "chunks-1": ["captured reply"] },
    actors: ["actor-root"],
  }
  const lifecycle: string[] = []
  const proxy: RecordingProxy = {
    port: 41235,
    baseUrl: "http://127.0.0.1:41235",
    baseUrlFor: (actorRef) => `http://127.0.0.1:41235/a/${encodeURIComponent(actorRef)}`,
    start: jest.fn(async () => {
      lifecycle.push("start")
    }),
    stop: jest.fn(async () => {
      lifecycle.push("stop")
    }),
    snapshot: jest.fn(() => {
      lifecycle.push("snapshot")
      return snapshot
    }),
  }
  mockCreateRecordingProxy.mockReturnValueOnce(proxy)
  return { proxy, snapshot, lifecycle }
}

const mockRegisteredPluginTools = new Map<string, PluginTool>()
const mockRegisterTool = jest.fn((_pluginId: string, tool: PluginTool) => {
  mockRegisteredPluginTools.set(tool.name, tool)
})
const mockUnregisterTool = jest.fn((toolName: string) => mockRegisteredPluginTools.delete(toolName))
/** Captured so a test can fire a hook from inside a turn and check attribution. */
const mockRegisteredHooks = new Map<string, Record<string, (...args: unknown[]) => unknown>>()
const mockRegisterHooks = jest.fn(
  (pluginId: string, hooks: Record<string, (...args: unknown[]) => unknown>) => {
    mockRegisteredHooks.set(pluginId, hooks)
  }
)
const mockUnregisterHooks = jest.fn((pluginId: string) => mockRegisteredHooks.delete(pluginId))

jest.mock("../../plugin/plugin-runtime", () => ({
  ensurePluginRuntime: jest.fn(async () => ({ ok: true })),
}))

jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({
    getRegistry: () => ({
      registerTool: mockRegisterTool,
      unregisterTool: mockUnregisterTool,
    }),
    getHooksManager: () => ({
      registerHooks: mockRegisterHooks,
      unregisterHooks: mockUnregisterHooks,
    }),
  }),
}))

jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: {
    getState: () => ({
      registerPluginTool: jest.fn(),
      unregisterPluginTool: jest.fn(),
    }),
  },
}))

const context = {
  emit: jest.fn(async (..._args: Parameters<AgentRpcServiceContext["emit"]>) => undefined),
  requestClient: jest.fn(),
}

describe("createAgentRuntimeService", () => {
  let home: string

  function fencedFixture(
    options: {
      teardownFails?: boolean
      hangs?: boolean
      proof?: boolean
      observeExecutor?: boolean
    } = {}
  ) {
    let emitExecutor!: (payload: unknown) => void
    let started!: () => void
    let finish!: () => void
    let toolHandler!: (request: PluginToolExecRequest) => Promise<PluginToolExecResponse>
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const release = new Promise<void>((resolve) => {
      finish = resolve
    })
    const close = jest.fn(async () => {
      if (options.teardownFails) throw new Error("teardown failed")
      if (options.proof !== false)
        emitExecutor({ type: "session_disposed", sessionId: "session-1", executorId: "executor-1" })
    })
    const runTurn = jest.fn(async (params: UnifiedTurnParams) => {
      await params.subscribePluginTools?.()
      if (options.observeExecutor !== false)
        emitExecutor({ type: "executor_started", sessionId: "session-1", executorId: "executor-1" })
      started()
      if (!options.hangs) params.signal?.addEventListener("abort", finish, { once: true })
      await release
      return {
        result: {
          schemaVersion: 1,
          type: "result",
          status: params.signal?.aborted ? "cancelled" : "completed",
          sessionId: "session-1",
          runId: "run-1",
          turnId: "turn-1",
          attemptId: "attempt-1",
          text: "done",
          backend: "builtin",
          model: "test",
          capabilities: [],
          session: { persisted: true, turnCount: 1 },
        },
        envelopes: [],
      } as UnifiedTurnResult
    })
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test" },
      home,
      runTurn,
      mintSessionId: () => "session-1",
      subscribeExecutorEvents: async (handler) => {
        emitExecutor = handler
        return () => undefined
      },
      subscribePluginTools: async (handler) => {
        toolHandler = handler
        return () => undefined
      },
      createLease: () => ({ close, current: null, openKey: null }) as never,
    })
    const fence = { childRunId: "child-1", dispatchEpoch: 2, leaseTtlMs: 100 }
    const start = async (fenced = true) => {
      await service.handle("session/create", {}, context as never)
      const running = service.handle(
        "turn/run",
        { sessionId: "session-1", input: "go", commandId: "target", ...(fenced ? { fence } : {}) },
        context as never
      )
      await ready
      return { running }
    }
    const stop = async (extra = {}) =>
      service.handle(
        "turn/abort",
        {
          sessionId: "session-1",
          commandId: "stop",
          targetTurnCommandId: "target",
          dispatchEpoch: 2,
          timeoutMs: 20,
          ...extra,
        },
        context as never
      )
    return {
      service,
      fence,
      start,
      stop,
      finish,
      ready,
      runTurn,
      close,
      tool: (request: PluginToolExecRequest) => toolHandler(request),
      emit: (payload: unknown) => emitExecutor(payload),
    }
  }

  it("fences a worker-dispatch session after control loss without granting another TTL", async () => {
    jest.useFakeTimers()
    const fixture = fencedFixture()
    try {
      const { running } = await fixture.start()
      await jest.advanceTimersByTimeAsync(60)
      fixture.service.controlLost?.()
      fixture.service.controlLost?.()
      await expect(
        fixture.service.handle(
          "dispatch/renew",
          { sessionId: "session-1", ...fixture.fence },
          context as never
        )
      ).resolves.toMatchObject({ renewed: false })
      expect(fixture.service.admitWorkerTool?.("session-1")).toMatchObject({ allowed: false })
      await expect(
        fixture.service.handle(
          "turn/followUp",
          { sessionId: "session-1", input: "late" },
          context as never
        )
      ).rejects.toThrow("admission")
      expect(fixture.runTurn.mock.calls[0][0].signal?.aborted).toBe(false)
      await jest.advanceTimersByTimeAsync(40)
      await running
      expect(fixture.runTurn.mock.calls[0][0].signal?.aborted).toBe(true)
      expect(fixture.runTurn).toHaveBeenCalledTimes(1)
      await fixture.service.close()
    } finally {
      jest.useRealTimers()
    }
  })

  it("the EOF probe drains a fenced dispatch without starting another tool after control loss", async () => {
    jest.useFakeTimers()
    const fixture = fencedFixture()
    const input = new PassThrough()
    const output = new PassThrough()
    const server = createAgentRpcServer({
      input,
      output,
      diagnostic: new PassThrough(),
      service: fixture.service,
      hostVersion: "test",
      runtimeVersion: "test",
      instanceId: "test",
    })
    try {
      await fixture.service.handle("session/create", {}, context as never)
      const serving = server.serve()
      for (const frame of [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            client: { name: "probe", version: "1" },
            protocolVersions: [2],
            capabilities: [],
            limits: {},
          },
        },
        { jsonrpc: "2.0", method: "initialized", params: {} },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "turn/run",
          params: {
            sessionId: "session-1",
            input: "go",
            commandId: "target",
            fence: fixture.fence,
          },
        },
      ])
        input.write(`${JSON.stringify(frame)}\n`)
      await fixture.ready
      await jest.advanceTimersByTimeAsync(60)
      // worker-connect owns this notification; plain RPC EOF itself still drains.
      fixture.service.controlLost?.()
      input.end()
      const tool = jest.fn()
      if (fixture.service.admitWorkerTool?.("session-1").allowed) tool()
      expect(tool).not.toHaveBeenCalled()
      expect(fixture.runTurn.mock.calls[0][0].signal?.aborted).toBe(false)
      await jest.advanceTimersByTimeAsync(40)
      await serving
      expect(fixture.runTurn.mock.calls[0][0].signal?.aborted).toBe(true)
    } finally {
      fixture.finish()
      await server.close()
      jest.useRealTimers()
    }
  })

  it("the local watchdog closes tool and turn admission and aborts at the deadline", async () => {
    jest.useFakeTimers()
    const fixture = fencedFixture()
    try {
      const { running } = await fixture.start()
      jest.setSystemTime(new Date("2030-01-01T00:00:00Z"))
      await jest.advanceTimersByTimeAsync(99)
      expect(fixture.service.admitWorkerTool?.("session-1")).toMatchObject({ allowed: true })
      await jest.advanceTimersByTimeAsync(1)
      await running
      expect(fixture.service.admitWorkerTool?.("session-1")).toMatchObject({ allowed: false })
      await expect(
        fixture.service.handle(
          "turn/run",
          { sessionId: "session-1", input: "again", fence: fixture.fence },
          context as never
        )
      ).rejects.toThrow("admission")
      await fixture.service.close()
    } finally {
      jest.useRealTimers()
    }
  })

  it("renewal is idempotent, matches child and epoch, and cannot revive a closed fence", async () => {
    jest.useFakeTimers()
    const fixture = fencedFixture()
    const renew = (extra = {}) =>
      fixture.service.handle(
        "dispatch/renew",
        { sessionId: "session-1", commandId: "renew", ...fixture.fence, ...extra },
        context as never
      )
    try {
      const { running } = await fixture.start()
      await jest.advanceTimersByTimeAsync(50)
      await expect(renew({ dispatchEpoch: 1, commandId: "old" })).resolves.toMatchObject({
        renewed: false,
      })
      await expect(renew({ dispatchEpoch: 3, commandId: "new" })).resolves.toMatchObject({
        renewed: false,
      })
      await expect(renew({ childRunId: "other", commandId: "other" })).resolves.toMatchObject({
        renewed: false,
      })
      await expect(renew()).resolves.toMatchObject({ renewed: true })
      await jest.advanceTimersByTimeAsync(50)
      await expect(renew()).resolves.toMatchObject({ renewed: true })
      await jest.advanceTimersByTimeAsync(50)
      await running
      await expect(renew({ commandId: "late" })).resolves.toMatchObject({ renewed: false })
      await fixture.service.close()
    } finally {
      jest.useRealTimers()
    }
  })

  it("strict stop confirms only after the target is idle and its executor disposal is proved", async () => {
    const fixture = fencedFixture()
    const { running } = await fixture.start()
    await fixture.service.handle(
      "turn/followUp",
      { sessionId: "session-1", input: "queued" },
      context as never
    )
    await expect(fixture.stop()).resolves.toMatchObject({
      stopped: true,
      turnStatus: "cancelled",
      followUpsDropped: 1,
      sessionStatus: "idle",
      targetTurnCommandId: "target",
      dispatchEpoch: 2,
    })
    await running
    expect(fixture.close).toHaveBeenCalledTimes(1)
    expect(fixture.runTurn).toHaveBeenCalledTimes(1)
    await fixture.service.close()
  })

  it("strict stop cancels pending permissions and elicitations before aborting", async () => {
    const fixture = fencedFixture()
    const { running } = await fixture.start()
    const params = fixture.runTurn.mock.calls[0][0]
    const permission = params.gate({
      type: "permission_request",
      sessionId: "session-1",
      requestId: "p1",
      toolUseID: "tool-1",
      toolName: "write_file",
      input: {},
    })
    const elicitation = fixture.tool({
      type: "plugin_tool_exec",
      sessionId: "session-1",
      toolUseId: "ask-1",
      name: "ask_user",
      args: { question: "Continue?" },
    })
    let atAbort: Record<string, unknown> | undefined
    params.signal?.addEventListener(
      "abort",
      () => {
        const state = JSON.parse(
          readFileSync(path.join(home, "sessions", "session-1", "rpc-state.json"), "utf8")
        )
        atAbort = { permissions: state.pendingPermissions, elicitations: state.pendingElicitations }
      },
      { once: true }
    )
    await expect(fixture.stop()).resolves.toMatchObject({ stopped: true })
    await expect(permission).resolves.toMatchObject({ decision: "deny" })
    await expect(elicitation).resolves.toMatchObject({ error: "worker admission closed" })
    expect(atAbort).toEqual({ permissions: {}, elicitations: {} })
    await running
    await fixture.service.close()
  })

  it("strict stop waits for the exact executor proof after teardown has returned", async () => {
    const fixture = fencedFixture({ proof: false })
    const { running } = await fixture.start()
    let confirmed = false
    const stopping = fixture.stop({ timeoutMs: 1000 }).then((value) => {
      confirmed = true
      return value
    })
    await running
    await Promise.resolve()
    expect(confirmed).toBe(false)
    fixture.emit({ type: "session_disposed", sessionId: "session-1", executorId: "executor-1" })
    await expect(stopping).resolves.toMatchObject({ stopped: true })
    await fixture.service.close()
  })

  it("control loss leaves generic unfenced sessions admitted", async () => {
    const fixture = fencedFixture()
    const { running } = await fixture.start(false)
    fixture.service.controlLost?.()
    expect(fixture.service.admitWorkerTool?.("session-1")).toMatchObject({ allowed: true })
    expect(fixture.runTurn.mock.calls[0][0].signal?.aborted).toBe(false)
    fixture.finish()
    await running
    await fixture.service.close()
  })

  it.each([false, true])(
    "passes worker tool admission for the exact session (fenced=%s)",
    async (fenced) => {
      const fixture = fencedFixture()
      const { running } = await fixture.start(fenced)
      try {
        const turn = fixture.runTurn.mock.calls[0][0]
        expect(turn.sessionId).toBe("session-1")
        expect(turn.workerToolAdmission).toBe(fenced)
        expect(turn.admitWorkerTool?.(turn.sessionId!)).toMatchObject({ allowed: true })
        expect(turn.admitWorkerTool?.("unknown-session")).toEqual({ allowed: false })
        if (fenced) {
          fixture.service.controlLost?.()
          expect(turn.admitWorkerTool?.(turn.sessionId!)).toMatchObject({ allowed: false })
        }
      } finally {
        fixture.finish()
        await running
        await fixture.service.close()
      }
    }
  )

  it("the watchdog disposes an idle executor that may still own background tools", async () => {
    jest.useFakeTimers()
    const fixture = fencedFixture()
    try {
      const { running } = await fixture.start()
      fixture.finish()
      await running
      expect(fixture.close).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(100)
      expect(fixture.close).toHaveBeenCalledTimes(1)
      await fixture.service.close()
    } finally {
      jest.useRealTimers()
    }
  })

  it.each([{ targetTurnCommandId: "other" }, { dispatchEpoch: 1 }])(
    "strict stop leaves a mismatched target or epoch unconfirmed: %j",
    async (mismatch) => {
      const fixture = fencedFixture()
      const { running } = await fixture.start()
      await expect(fixture.stop(mismatch)).resolves.toMatchObject({ stopped: false })
      expect(fixture.runTurn.mock.calls[0][0].signal?.aborted).toBe(false)
      fixture.finish()
      await running
      await fixture.service.close()
    }
  )

  it("strict stop reports a target that completed naturally as completed", async () => {
    const fixture = fencedFixture()
    const { running } = await fixture.start()
    fixture.finish()
    await running
    await expect(fixture.stop()).resolves.toMatchObject({ stopped: true, turnStatus: "completed" })
    await fixture.service.close()
  })

  it("strict stop times out without confirming an active target", async () => {
    jest.useFakeTimers()
    const fixture = fencedFixture({ hangs: true })
    try {
      const { running } = await fixture.start()
      const stopping = fixture.stop()
      await jest.advanceTimersByTimeAsync(20)
      await expect(stopping).resolves.toMatchObject({ stopped: false, sessionStatus: "running" })
      fixture.finish()
      await running
      await fixture.service.close()
    } finally {
      jest.useRealTimers()
    }
  })

  it("strict stop does not treat a successful close, session_ended or turn_settled as disposal proof", async () => {
    jest.useFakeTimers()
    const fixture = fencedFixture({ proof: false })
    try {
      const { running } = await fixture.start()
      const stopping = fixture.stop()
      fixture.emit({ type: "session_ended", sessionId: "session-1", executorId: "executor-1" })
      fixture.emit({ type: "turn_settled", sessionId: "session-1", executorId: "executor-1" })
      fixture.emit({ type: "session_disposed", sessionId: "session-1", executorId: "old-executor" })
      await jest.advanceTimersByTimeAsync(20)
      await expect(stopping).resolves.toMatchObject({ stopped: false })
      await running
      await fixture.service.close()
    } finally {
      jest.useRealTimers()
    }
  })

  it("strict stop remains unconfirmed when executor teardown fails", async () => {
    const fixture = fencedFixture({ teardownFails: true })
    const { running } = await fixture.start()
    await expect(fixture.stop()).resolves.toMatchObject({ stopped: false })
    await running
    await fixture.service.close().catch(() => undefined)
  })

  it("strict stop stays unconfirmed for an executor with no observable lifecycle identity", async () => {
    const fixture = fencedFixture({ observeExecutor: false })
    const { running } = await fixture.start()
    await expect(fixture.stop()).resolves.toMatchObject({ stopped: false })
    await running
    await fixture.service.close()
  })

  it("strict stop never reuses old disposal proof for an unobserved replacement executor", async () => {
    const fixture = fencedFixture()
    const { running } = await fixture.start()
    fixture.finish()
    await running
    fixture.emit({ type: "session_disposed", sessionId: "session-1", executorId: "executor-1" })
    // A replacement transport is listening, but its executor has not identified itself.
    await fixture.runTurn.mock.calls[0][0].subscribePluginTools?.()
    fixture.emit({ type: "executor_started", sessionId: "session-1", executorId: "" })
    await expect(fixture.stop()).resolves.toMatchObject({ stopped: false })
    await fixture.service.close()
  })

  it.each(["claude-agent-sdk", "ai-sdk", "external"])(
    "declares Worker fencing only for a sidecar execution profile: %s",
    async (runtimeAdapter) => {
      const service = createAgentRuntimeService({
        config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test" },
        home,
        workerDispatch: {
          manifest: { executionProfile: { runtimeAdapter } } as never,
          resolveHandoffWorkspace: () => home,
        },
      })
      expect(service.capabilities).toContain("turn-interrupt-v1")
      expect(service.capabilities.includes("worker-self-fence-v1")).toBe(
        runtimeAdapter !== "external"
      )
      await service.close()
    }
  )

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), "cognia-agent-rpc-"))
    context.emit.mockClear()
    context.requestClient.mockReset()
    mockRegisteredPluginTools.clear()
    mockRegisterTool.mockClear()
    mockUnregisterTool.mockClear()
    mockRegisteredHooks.clear()
    mockRegisterHooks.mockClear()
    mockUnregisterHooks.mockClear()
    mockCreateRecordingProxy.mockReset()
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  it("binds the RPC fallback tool handler to the hosted session's current search config", async () => {
    const { makeConfiguredCliPluginToolHandle } = jest.requireMock(
      "../configured-plugin-tool-handle"
    ) as { makeConfiguredCliPluginToolHandle: jest.Mock }
    makeConfiguredCliPluginToolHandle.mockClear()
    const config = {
      ...DEFAULT_RESOLVED_CONFIG,
      cwd: home,
      model: "test-model",
      search: {
        defaultProvider: "brave" as const,
        providers: { brave: { apiKey: "search-key" } },
      },
    }
    const subscribePluginTools = jest.fn(
      async (_handler: (request: PluginToolExecRequest) => Promise<PluginToolExecResponse>) => () =>
        undefined
    )
    const runTurn = jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
      const unsubscribe = await params.subscribePluginTools?.()
      unsubscribe?.()
      return {
        result: {
          schemaVersion: 1,
          type: "result",
          status: "completed",
          sessionId: params.sessionId ?? "session-1",
          runId: "run-1",
          turnId: "turn-1",
          attemptId: "attempt-1",
          text: "done",
          backend: "builtin",
          model: "test-model",
          capabilities: [],
          session: { persisted: true },
        },
        envelopes: [],
      }
    })
    const service = createAgentRuntimeService({
      config,
      home,
      runTurn,
      subscribePluginTools,
      mintSessionId: () => "session-1",
    })
    await service.handle("session/create", {}, context as never)

    await service.handle(
      "turn/run",
      { sessionId: "session-1", input: "search", commandId: "run-search" },
      context as never
    )

    expect(subscribePluginTools).toHaveBeenCalledTimes(1)
    expect(makeConfiguredCliPluginToolHandle).toHaveBeenCalledWith(config)
    await service.close()
  })

  it("creates, runs, streams, reads, branches, and closes canonical sessions", async () => {
    const envelope = {
      schemaVersion: 1 as const,
      eventId: "event-1",
      sequence: 1,
      sessionId: "session-1",
      runId: "run-1",
      attemptId: "attempt-1",
      turnId: "turn-1",
      timestamp: new Date(0).toISOString(),
      hostRef: "test",
      runtime: "builtin",
      event: { kind: "lifecycle", phase: "started" },
    } satisfies AgentEventEnvelope
    const runTurn = jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
      params.onEnvelope?.(envelope)
      return {
        result: {
          schemaVersion: 1 as const,
          type: "result" as const,
          status: "completed" as const,
          sessionId: params.sessionId ?? "session-1",
          runId: "run-1",
          turnId: "turn-1",
          attemptId: "attempt-1",
          text: "done",
          backend: "builtin",
          model: "test-model",
          capabilities: ["session.resume"],
          session: { persisted: true, turnCount: 0 },
        },
        envelopes: [envelope],
      }
    })
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      runTurn,
      mintSessionId: () => "session-1",
    })

    const created = await service.handle("session/create", { name: "SDK" }, context as never)
    const outcome = await service.handle(
      "turn/run",
      { sessionId: "session-1", input: "hello", commandId: "run-command" },
      context as never
    )
    const state = await service.handle(
      "session/state",
      { sessionId: "session-1" },
      context as never
    )
    const fork = await service.handle(
      "session/fork",
      { sessionId: "session-1", name: "forked", commandId: "fork-command" },
      context as never
    )

    expect(created).toMatchObject({
      sessionId: "session-1",
      spec: {
        specVersion: 2,
        runtimeAdapter: "claude-agent-sdk",
        modelBindings: { primary: "test-model" },
        identity: { sessionId: "session-1", runId: "session-1" },
      },
    })
    expect(outcome).toMatchObject({ status: "completed", result: { text: "done" } })
    expect(state).toMatchObject({ sessionId: "session-1", status: "idle" })
    expect(fork.sessionId).not.toBe("session-1")
    expect(context.emit).toHaveBeenCalledWith("agent/event", {
      sessionId: "session-1",
      envelope,
    })

    await service.handle(
      "session/close",
      { sessionId: "session-1", commandId: "close-command" },
      context as never
    )
    await service.close()
  })

  it("rejects a concurrent run and returns the original command receipt on duplicates", async () => {
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const runTurn = jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
      await blocked
      return {
        result: {
          schemaVersion: 1 as const,
          type: "result" as const,
          status: "completed" as const,
          sessionId: params.sessionId ?? "session-1",
          runId: "run-1",
          turnId: "turn-1",
          attemptId: "attempt-1",
          text: "done",
          backend: "builtin",
          model: "test-model",
          capabilities: [],
          session: { persisted: true },
        },
        envelopes: [],
      }
    })
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      runTurn,
      mintSessionId: () => "session-1",
    })
    await service.handle("session/create", {}, context as never)
    const firstRun = service.handle(
      "turn/run",
      { sessionId: "session-1", input: "one", commandId: "run-one" },
      context as never
    )

    await expect(
      service.handle(
        "turn/run",
        { sessionId: "session-1", input: "two", commandId: "run-two" },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "session_busy" } })

    const firstRename = await service.handle(
      "session/rename",
      { sessionId: "session-1", name: "renamed", commandId: "rename-one" },
      context as never
    )
    const duplicateRename = await service.handle(
      "session/rename",
      { sessionId: "session-1", name: "ignored", commandId: "rename-one" },
      context as never
    )
    expect(duplicateRename).toEqual(firstRename)
    expect(duplicateRename).toMatchObject({ commandId: "rename-one" })

    release()
    await firstRun
    await service.close()
  })

  it.each([
    [true, true],
    [false, true],
    [true, false],
  ])(
    "steers an in-flight turn with provider adapter=%s and visibility port=%s",
    async (withAdapter, withVisibilityPort) => {
      let release!: () => void
      let entered!: () => void
      const blocked = new Promise<void>((resolve) => {
        release = resolve
      })
      const turnEntered = new Promise<void>((resolve) => {
        entered = resolve
      })
      const steer = jest.fn(async (_text: string) => {})
      const builtinSteer = jest.mocked(claudeIpc.steerSession).mockResolvedValue({ accepted: true })
      builtinSteer.mockClear()
      const liveSession = {
        sessionId: "provider-1",
        ...(withAdapter ? { steer } : {}),
        ...(withVisibilityPort
          ? { assertPersonalControlVisibility: jest.fn(async () => undefined) }
          : {}),
        close: jest.fn(async () => {}),
      }
      const runTurn = jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
        // Populate the lease the way runUnifiedTurn does — the steer channel
        // lives on this provider session, not the claude_session_control path.
        params.providerSession?.session("test-key", () => liveSession as never)
        entered()
        await blocked
        return {
          result: {
            schemaVersion: 1,
            type: "result",
            status: "completed",
            sessionId: params.sessionId ?? "session-1",
            runId: "run-1",
            turnId: "turn-1",
            attemptId: "attempt-1",
            text: "done",
            backend: "builtin",
            model: "test-model",
            capabilities: [],
            session: { persisted: true },
          },
          envelopes: [],
        }
      })
      const service = createAgentRuntimeService({
        config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
        home,
        runTurn,
        mintSessionId: () => "session-1",
      })
      await service.handle("session/create", {}, context as never)
      const run = service.handle(
        "turn/run",
        { sessionId: "session-1", input: "start", commandId: "run-1" },
        context as never
      )
      // The turn must be in flight — steering an idle session is a usage error.
      await turnEntered
      const steering = service.handle(
        "turn/steer",
        {
          sessionId: "session-1",
          input: "adjust course",
          commandId: "steer-1",
          hostOwnedTranscriptControl: "forged",
        },
        context as never
      )

      if (!withVisibilityPort) {
        await expect(steering).rejects.toMatchObject({
          structuredError: { code: "unsupported_capability" },
        })
        expect(steer).not.toHaveBeenCalled()
        expect(builtinSteer).not.toHaveBeenCalled()
      } else if (withAdapter) {
        const steered = await steering
        expect(steer).toHaveBeenCalledWith("adjust course")
        expect(builtinSteer).not.toHaveBeenCalled()
        expect(steered).toMatchObject({ commandId: "steer-1", accepted: true })
      } else {
        const steered = await steering
        expect(builtinSteer).toHaveBeenCalledWith("session-1", "adjust course", undefined, {
          priority: "now",
          commandId: "steer-1",
          hostOwnedTranscriptControl: claudeIpc.HOST_OWNED_TRANSCRIPT_CONTROL,
        })
        expect(steered).toMatchObject({ commandId: "steer-1", accepted: true })
      }

      release()
      await run
      await service.close()
      builtinSteer.mockRestore()
    }
  )

  it("fails closed on unsupported handoff and deduplicates worker session creation", async () => {
    const handoff = {
      envelopeVersion: 1 as const,
      identity: {
        parentRunId: "run-parent",
        childRunId: "run-child",
        depth: 1,
        parentChain: ["run-parent"],
      },
      task: { prompt: "Implement the child task" },
      execution: { mode: "orchestrated" as const },
      resources: [{ kind: "repository", ref: "repository:project-1:repo-1" }],
      createdAt: "2026-08-12T00:00:00.000Z",
    }
    const unsupported = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
    })
    await expect(
      unsupported.handle("session/create", { commandId: "lease-1", handoff }, context as never)
    ).rejects.toMatchObject({ structuredError: { code: "unsupported_capability" } })
    await unsupported.close()

    const resolveHandoffWorkspace = jest.fn(async () => path.join(home, "isolated-workspace"))
    const workerManifest = {
      manifestVersion: 1 as const,
      runtime: "builtin",
      models: ["test-model"],
      hardCapabilities: ["filesystem.write"],
      maxActiveTurns: 1,
      credentialProfileRefs: ["credential:test"],
      workspaceBindingRefs: ["repository:project-1:repo-1"],
      taskWorkspace: { enabled: true },
      sandbox: { capabilities: ["filesystem.write"] },
      platform: { os: "linux", arch: "x64" },
    }
    const validateHandoffExecution = jest.fn()
    const worker = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      mintSessionId: () => "remote-session-1",
      workerDispatch: {
        manifest: workerManifest,
        resolveHandoffWorkspace,
        validateHandoffExecution,
      },
    })

    const first = await worker.handle(
      "session/create",
      { commandId: "lease-2", handoff },
      context as never
    )
    const duplicate = await worker.handle(
      "session/create",
      { commandId: "lease-2", handoff },
      context as never
    )

    expect(duplicate).toEqual(first)
    expect(first).toMatchObject({ sessionId: "remote-session-1", commandId: "lease-2" })
    expect(resolveHandoffWorkspace).toHaveBeenCalledTimes(1)
    validateHandoffExecution.mockImplementationOnce(() => {
      throw new Error("worker execution profile changed")
    })
    await expect(
      worker.handle(
        "turn/run",
        { sessionId: "remote-session-1", input: "start", commandId: "turn-1" },
        context as never
      )
    ).rejects.toThrow("worker execution profile changed")
    expect(validateHandoffExecution).toHaveBeenCalledWith(handoff)
    await worker.close()

    const restarted = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      mintSessionId: () => "must-not-create-another-session",
      workerDispatch: { manifest: workerManifest, resolveHandoffWorkspace },
    })
    await expect(
      restarted.handle("session/create", { commandId: "lease-2", handoff }, context as never)
    ).resolves.toEqual(first)
    expect(resolveHandoffWorkspace).toHaveBeenCalledTimes(1)
    await restarted.close()
  })

  it("transfers a provisioning capture to only the first turn and closes an unused session lease", async () => {
    const handoff = {
      envelopeVersion: 1 as const,
      identity: { parentRunId: "parent", childRunId: "child", depth: 1, parentChain: ["parent"] },
      task: { prompt: "Inspect" },
      execution: { mode: "orchestrated" as const },
      createdAt: new Date().toISOString(),
    }
    const captures: NonNullable<UnifiedTurnParams["workspaceCaptureLease"]>[] = []
    let nextId = 0
    const runTurn = emittingTurn(0)
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      runTurn,
      mintSessionId: () => `lease-session-${++nextId}`,
      workerDispatch: {
        manifest: { hardCapabilities: [] } as never,
        resolveHandoffWorkspace: async (_handoff, commandId, sessionId) => {
          const capture = {
            sessionId: sessionId!,
            taskId: "worker-task",
            runId: commandId,
            workspaceRoot: home,
            executionRoot: home,
            settle: jest.fn(async () => {}),
            markExecutorUnconfirmed: jest.fn(async () => {}),
            close: jest.fn(async () => {}),
          }
          captures.push(capture)
          return { cwd: home, capture }
        },
      },
    })
    const created = (await service.handle(
      "session/create",
      { commandId: "provision-1", handoff },
      context as never
    )) as { sessionId: string }
    await service.handle(
      "turn/run",
      { sessionId: created.sessionId, commandId: "first-turn", input: "first" },
      context as never
    )
    expect(runTurn.mock.calls[0][0].workspaceCaptureLease).toBe(captures[0])
    expect(captures[0].sessionId).toBe(created.sessionId)
    expect(captures[0].close).toHaveBeenCalledTimes(1)
    await service.handle(
      "turn/run",
      { sessionId: created.sessionId, commandId: "second-turn", input: "second" },
      context as never
    )
    expect(runTurn.mock.calls[1][0].workspaceCaptureLease).toBeUndefined()
    await service.handle("session/create", { commandId: "provision-2", handoff }, context as never)
    await service.close()
    expect(captures[1].close).toHaveBeenCalledTimes(1)
  })

  it("drains: refuses new work with its reason and lets the running turn finish", async () => {
    const handoff = {
      envelopeVersion: 1 as const,
      identity: { parentRunId: "parent", childRunId: "child", depth: 1, parentChain: ["parent"] },
      task: { prompt: "Inspect" },
      execution: { mode: "orchestrated" as const },
      createdAt: new Date().toISOString(),
    }
    let nextId = 0
    let finishTurn!: () => void
    let provisioned: ((value: { cwd: string; capture: never }) => void) | undefined
    const turn = emittingTurn(0)
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      runTurn: (async (params: UnifiedTurnParams) => {
        await new Promise<void>((resolve) => (finishTurn = resolve))
        return turn(params)
      }) as never,
      mintSessionId: () => `drain-${++nextId}`,
      workerDispatch: {
        manifest: { hardCapabilities: [] } as never,
        resolveHandoffWorkspace: (_handoff, commandId) =>
          commandId === "slow" ? new Promise((resolve) => (provisioned = resolve)) : { cwd: home },
      },
    })
    const emit = jest.fn(async () => undefined)
    const create = (commandId: string) =>
      service.handle("session/create", { commandId, handoff }, context as never) as Promise<{
        sessionId: string
      }>
    const run = (sessionId: string, commandId: string) =>
      service.handle("turn/run", { sessionId, commandId, input: "go" }, context as never)
    const refusal = { structuredError: { code: "worker_draining" } }

    const busy = await create("busy")
    const idle = await create("idle")
    const running = run(busy.sessionId, "turn")
    while (!finishTurn) await new Promise((resolve) => setTimeout(resolve, 0))
    const provisioning = create("slow")
    while (!provisioned) await new Promise((resolve) => setTimeout(resolve, 0))

    // Asked before the handshake ends, the signal waits for the client.
    service.stopAccepting!()
    expect(emit).not.toHaveBeenCalled()
    service.connected!({ emit, requestClient: jest.fn() } as never)
    service.stopAccepting!()
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith(
      "runtime/diagnostic",
      expect.objectContaining({ code: "worker_draining" })
    )

    const close = jest.fn(async () => undefined)
    provisioned({ cwd: home, capture: { close } as never })
    await expect(provisioning).rejects.toMatchObject(refusal)
    expect(close).toHaveBeenCalledTimes(1)
    await expect(create("late")).rejects.toMatchObject(refusal)
    await expect(run(idle.sessionId, "late-turn")).rejects.toMatchObject(refusal)
    expect(service.activeTurns!()).toBe(1)
    await expect(
      service.handle("session/state", { sessionId: busy.sessionId }, context as never)
    ).resolves.toMatchObject({ status: "running" })
    await expect(
      service.handle("session/entries", { sessionId: busy.sessionId }, context as never)
    ).resolves.toBeDefined()
    finishTurn()
    await expect(running).resolves.toMatchObject({ status: "completed" })
    expect(service.activeTurns!()).toBe(0)
    await service.handle("session/close", { sessionId: busy.sessionId }, context as never)
    await service.close()
  })

  it("closes a late provisioning lease when the RPC service shut down during acquisition", async () => {
    const handoff = {
      envelopeVersion: 1 as const,
      identity: { parentRunId: "parent", childRunId: "child", depth: 1, parentChain: ["parent"] },
      task: { prompt: "Inspect" },
      execution: { mode: "orchestrated" as const },
      createdAt: new Date().toISOString(),
    }
    const capture = {
      sessionId: "closing-session",
      taskId: "task",
      runId: "provision",
      workspaceRoot: home,
      executionRoot: home,
      settle: jest.fn(async () => {}),
      markExecutorUnconfirmed: jest.fn(async () => {}),
      close: jest.fn(async () => {}),
    }
    let finish!: (value: { cwd: string; capture: typeof capture }) => void
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      mintSessionId: () => "closing-session",
      workerDispatch: {
        manifest: { hardCapabilities: [] } as never,
        resolveHandoffWorkspace: () =>
          new Promise((resolve) => {
            finish = resolve
          }),
      },
    })
    const creating = service.handle(
      "session/create",
      { commandId: "provision", handoff },
      context as never
    )
    while (!finish) await new Promise((resolve) => setTimeout(resolve, 0))
    await service.close()
    finish({ cwd: home, capture })
    await expect(creating).rejects.toThrow("service is closing")
    expect(capture.close).toHaveBeenCalledTimes(1)
  })

  it("honors the dormant turnOptions receiver without manufacturing an authority policy", async () => {
    const handoff = {
      envelopeVersion: 1 as const,
      identity: { parentRunId: "parent", childRunId: "child", depth: 1, parentChain: ["parent"] },
      task: { prompt: "Inspect" },
      execution: {
        mode: "orchestrated" as const,
        turnOptions: { permissionMode: "plan" as const, allowedTools: ["Read"] },
      },
      createdAt: new Date().toISOString(),
    }
    const runTurn = emittingTurn(0, "defaults-session")
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home },
      home,
      mintSessionId: () => "defaults-session",
      runTurn,
      workerDispatch: {
        manifest: { hardCapabilities: ["worker-policy-v1"] } as never,
        resolveHandoffWorkspace: async () => home,
      },
    })
    try {
      await service.handle(
        "session/create",
        { commandId: "create-defaults", handoff },
        context as never
      )
      await service.handle(
        "turn/run",
        { sessionId: "defaults-session", commandId: "run-defaults", input: "Inspect" },
        context as never
      )
      const resolve = runTurn.mock.calls[0][0].resolveOptions!
      jest.mocked(resolveRemoteWorkerOptions).mockResolvedValueOnce({})
      await resolve({ permissionCeiling: { permissionMode: "acceptEdits" } } as never)
      expect(resolveRemoteWorkerOptions).toHaveBeenLastCalledWith(
        expect.objectContaining({
          permissionCeiling: { permissionMode: "plan", allowedTools: ["Read"] },
        }),
        { policyVersion: 1, sandboxRequired: false },
        home
      )
      expect(handoff.execution).not.toHaveProperty("policy")
    } finally {
      await service.close()
    }
  })

  it("restores remote restrictions after restart and clamps live permission changes", async () => {
    const handoff = {
      envelopeVersion: 1 as const,
      identity: { parentRunId: "parent", childRunId: "child", depth: 1, parentChain: ["parent"] },
      task: { prompt: "Inspect" },
      execution: {
        mode: "orchestrated" as const,
        policy: {
          policyVersion: 1 as const,
          sandboxRequired: false,
          permissionMode: "plan" as const,
          allowedTools: ["Read"],
        },
      },
      createdAt: new Date().toISOString(),
    }
    const workerDispatch = {
      manifest: { hardCapabilities: ["worker-policy-v1"] } as never,
      resolveHandoffWorkspace: async () => home,
    }
    const config = { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" }
    const first = createAgentRuntimeService({
      config,
      home,
      mintSessionId: () => "policy-session",
      workerDispatch,
    })
    await first.handle("session/create", { commandId: "create-policy", handoff }, context as never)
    await first.close()
    const runTurn = emittingTurn(0, "policy-session")
    const restarted = createAgentRuntimeService({ config, home, workerDispatch, runTurn })
    await restarted.handle(
      "session/permissionMode/set",
      { sessionId: "policy-session", commandId: "raise-mode", mode: "bypassPermissions" },
      context as never
    )
    await restarted.handle(
      "turn/run",
      { sessionId: "policy-session", commandId: "run-policy", input: "Inspect" },
      context as never
    )
    const params = runTurn.mock.calls[0][0]
    expect(params.config.permissionMode).toBe("plan")
    expect(params.resolveOptions).toEqual(expect.any(Function))
    await restarted.close()
  })

  it("keeps a failed required worker sandbox binding closed on every attempted turn", async () => {
    const handoff = {
      envelopeVersion: 1 as const,
      identity: { parentRunId: "parent", childRunId: "child", depth: 1, parentChain: ["parent"] },
      task: { prompt: "Inspect" },
      execution: {
        mode: "orchestrated" as const,
        policy: {
          policyVersion: 1 as const,
          sandboxRequired: true,
          permissionMode: "plan" as const,
        },
      },
      createdAt: new Date().toISOString(),
    }
    const workerDispatch = {
      manifest: {
        hardCapabilities: ["worker-policy-v1"],
        executionProfile: { runtimeAdapter: "cli", sandbox: { filesystem: true } },
      } as never,
      resolveHandoffWorkspace: async () => home,
    }
    const runTurn = emittingTurn(0, "closed-policy-session")
    const bind = jest
      .spyOn(sandboxSessionRuntime, "bindSession")
      .mockRejectedValue(new Error("offline"))
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home },
      home,
      mintSessionId: () => "closed-policy-session",
      workerDispatch,
      runTurn,
    })
    try {
      await service.handle(
        "session/create",
        { commandId: "create-closed-policy", handoff },
        context as never
      )
      for (const commandId of ["attempt1", "attempt2"]) {
        await expect(
          service.handle(
            "turn/run",
            { sessionId: "closed-policy-session", commandId, input: "Inspect" },
            context as never
          )
        ).rejects.toThrow("Required worker sandbox")
      }
      expect(runTurn).not.toHaveBeenCalled()
    } finally {
      bind.mockRestore()
      await service.close()
    }
  })

  it("persists tags and command receipts across host restarts", async () => {
    const config = { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" }
    const first = createAgentRuntimeService({
      config,
      home,
      mintSessionId: () => "session-1",
    })
    await first.handle("session/create", { tags: ["sdk", "sdk"] }, context as never)
    const receipt = await first.handle(
      "session/tag",
      { sessionId: "session-1", tags: ["durable"], commandId: "tag-one" },
      context as never
    )

    const restarted = createAgentRuntimeService({ config, home })
    const duplicate = await restarted.handle(
      "session/tag",
      { sessionId: "session-1", tags: ["ignored"], commandId: "tag-one" },
      context as never
    )
    const state = await restarted.handle(
      "session/state",
      { sessionId: "session-1" },
      context as never
    )

    expect(duplicate).toEqual(receipt)
    expect(state).toMatchObject({ tags: ["durable"], recoveryRequired: false })
    await first.close()
    await restarted.close()
  })

  it("imports, exports, and deletes canonical sessions without bypassing the store", async () => {
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
    })
    const turns = [
      { turnId: "turn-1:user", role: "user" as const, text: "hello" },
      { turnId: "turn-1:assistant", role: "assistant" as const, text: "hi" },
    ]
    const imported = await service.handle(
      "session/import",
      {
        session: {
          header: {
            canonicalVersion: 1,
            canonicalSessionId: "imported-1",
            sourceRuntime: "external",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            turnCount: turns.length,
            importFidelity: "structured",
            sequenceDigest: computeSequenceDigest(turns),
          },
          turns,
        },
      },
      context as never
    )
    const exported = await service.handle(
      "session/export",
      { sessionId: imported.sessionId },
      context as never
    )
    expect(
      (exported.turns as Array<{ role: string; text: string }>).map(({ role, text }) => ({
        role,
        text,
      }))
    ).toEqual([
      { role: "user", text: "hello" },
      { role: "assistant", text: "hi" },
    ])

    const deleted = await service.handle(
      "session/delete",
      { sessionId: imported.sessionId, commandId: "delete-one" },
      context as never
    )
    expect(deleted).toMatchObject({ deleted: true, commandId: "delete-one" })
    await expect(
      service.handle("session/open", { sessionId: imported.sessionId }, context as never)
    ).rejects.toMatchObject({ structuredError: { code: "session_not_found" } })
    await service.close()
  })

  it("supports idempotent session/import and explicit conflict semantics (A16)", async () => {
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
    })
    const turns = [
      { turnId: "turn-1:user", role: "user" as const, text: "hello" },
      { turnId: "turn-1:assistant", role: "assistant" as const, text: "hi" },
    ]
    const sessionPayload = {
      header: {
        canonicalVersion: 1,
        canonicalSessionId: "idem-session-1",
        sourceRuntime: "external",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        turnCount: turns.length,
        importFidelity: "structured",
        sequenceDigest: computeSequenceDigest(turns),
      },
      turns,
    }
    const first = await service.handle(
      "session/import",
      { session: sessionPayload, idempotencyKey: "import-op-1" },
      context as never
    )
    expect(first).toMatchObject({
      sessionId: "idem-session-1",
      deduplicated: false,
      conflictAction: "created",
    })

    // Same idempotencyKey reuses the existing session rather than creating a copy.
    const replay = await service.handle(
      "session/import",
      { session: sessionPayload, idempotencyKey: "import-op-1" },
      context as never
    )
    expect(replay).toMatchObject({
      sessionId: "idem-session-1",
      deduplicated: true,
      conflictAction: "reused",
    })

    // Explicit `onConflict: "fail"` rejects duplicate id.
    await expect(
      service.handle(
        "session/import",
        { session: sessionPayload, onConflict: "fail" },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "usage_error" } })

    // Default duplicate without idempotencyKey creates a copy and reports conflictAction: "copied".
    const copy = await service.handle(
      "session/import",
      { session: sessionPayload },
      context as never
    )
    expect(copy.sessionId).not.toBe("idem-session-1")
    expect(copy).toMatchObject({
      deduplicated: false,
      conflictAction: "copied",
      requestedSessionId: "idem-session-1",
    })
    await service.close()
  })

  it("returns a real compaction boundary and restores its live undo snapshot once", async () => {
    let onCompactionEvent: ((payload: unknown) => void) | undefined
    const unsubscribe = jest.fn()
    const restore = jest.fn(async () => undefined)
    const compact = jest.fn(async (sessionId: string, _focus?: string) => {
      onCompactionEvent?.({
        type: "event",
        sessionId,
        event: {
          type: "system",
          subtype: "compact_boundary",
          uuid: "boundary-1",
          compact_metadata: { pre_messages: [{ role: "user", content: "before" }] },
        },
      })
    })
    const closeLease = jest.fn(async () => undefined)
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      mintSessionId: () => "session-1",
      createLease: () =>
        ({
          current: {
            isLive: () => true,
            assertPersonalControlVisibility: jest.fn(async () => undefined),
          },
          openKey: "live",
          session: jest.fn(),
          replace: jest.fn(),
          close: closeLease,
        }) as never,
      subscribeCompactionEvents: async (handler) => {
        onCompactionEvent = handler
        return unsubscribe
      },
      compact: compact as never,
      restore,
    })
    await service.handle("session/create", {}, context as never)

    await expect(
      service.handle(
        "session/compact",
        {
          sessionId: "session-1",
          instructions: "Preserve alice@example.com",
          commandId: "compact-unsafe",
        },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "permission_denied" } })
    expect(compact).not.toHaveBeenCalled()

    await expect(
      service.handle(
        "session/compact",
        { sessionId: "session-1", instructions: "preserve decisions", commandId: "compact-one" },
        context as never
      )
    ).resolves.toEqual({
      accepted: true,
      commandId: "compact-one",
      undoAvailable: true,
      boundaryId: "compact-boundary-1",
    })
    expect(compact).toHaveBeenCalledWith("session-1", "preserve decisions", {
      commandId: "compact-one",
      hostOwnedTranscriptControl: claudeIpc.HOST_OWNED_TRANSCRIPT_CONTROL,
    })
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    await expect(
      service.handle(
        "session/compact/undo",
        {
          sessionId: "session-1",
          boundaryId: "compact-boundary-1",
          commandId: "undo-one",
        },
        context as never
      )
    ).resolves.toEqual({ accepted: true, commandId: "undo-one" })
    expect(restore).toHaveBeenCalledWith("session-1", [{ role: "user", content: "before" }], {
      hostOwnedTranscriptControl: claudeIpc.HOST_OWNED_TRANSCRIPT_CONTROL,
    })
    await expect(
      service.handle(
        "session/compact/undo",
        {
          sessionId: "session-1",
          boundaryId: "compact-boundary-1",
          commandId: "undo-two",
        },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "unsupported_capability" } })
    await service.close()
    expect(closeLease).toHaveBeenCalledTimes(1)
  })

  it("validates MCP configuration before a session is live and injects it into the next turn", async () => {
    const runTurn = jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
      expect(await params.resolveMcpServers?.()).toEqual([
        expect.objectContaining({ id: "mcp-1", name: "local", transport: "stdio" }),
      ])
      return {
        result: {
          schemaVersion: 1,
          type: "result",
          status: "completed",
          sessionId: params.sessionId ?? "session-1",
          runId: "run-1",
          turnId: "turn-1",
          attemptId: "attempt-1",
          text: "done",
          backend: "builtin",
          model: "test-model",
          capabilities: [],
          session: { persisted: true },
        },
        envelopes: [],
      }
    })
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      runTurn,
      mintSessionId: () => "session-1",
    })
    const server = {
      id: "mcp-1",
      name: "local",
      displayName: "Local",
      transport: "stdio",
      config: { command: "node", args: ["server.mjs"] },
      enabled: true,
      schemaVersion: 1,
      revision: 1,
      credentialVersion: 0,
      origin: "manual",
      trust: { state: "trusted" },
      createdAt: 1,
      updatedAt: 1,
    }

    await expect(
      service.handle("mcp/configure", { servers: [server] }, context as never)
    ).resolves.toEqual({ configured: 1, applied: {} })
    await service.handle("session/create", {}, context as never)
    await service.handle(
      "turn/run",
      { sessionId: "session-1", input: "use MCP", commandId: "run-with-mcp" },
      context as never
    )
    expect(runTurn).toHaveBeenCalledTimes(1)
    await service.close()
  })

  it("projects live MCP reconfiguration into the SDK server map", async () => {
    const control = jest
      .mocked(claudeIpc.sessionControl)
      .mockResolvedValueOnce({ added: ["local"] })
    const invalidateOptions = jest.fn()
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      mintSessionId: () => "session-live",
      createLease: () =>
        ({ current: { isLive: () => true, invalidateOptions }, close: jest.fn() }) as never,
    })
    try {
      await service.handle("session/create", {}, context as never)
      await service.handle(
        "mcp/configure",
        {
          servers: [
            {
              id: "mcp-1",
              name: "local",
              displayName: "Local",
              transport: "stdio",
              config: { command: "node", args: ["server.mjs"], env: { TOOL_MODE: "read" } },
              enabled: true,
              schemaVersion: 1,
              revision: 1,
              credentialVersion: 0,
              origin: "manual",
              trust: { state: "trusted" },
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        },
        context as never
      )
      expect(control).toHaveBeenCalledWith("session-live", "setMcpServers", {
        servers: {
          local: {
            type: "stdio",
            command: "node",
            args: ["server.mjs"],
            env: { TOOL_MODE: "read" },
          },
        },
      })
      expect(invalidateOptions).toHaveBeenCalled()
    } finally {
      await service.close()
      control.mockClear()
    }
  })

  it("snapshots and restores the effective sandbox policy", async () => {
    const sessionRoot = path.join(home, "sessions")
    const statePath = path.join(sessionRoot, "session-1", "rpc-state.json")
    mkdirSync(path.dirname(statePath), { recursive: true })
    writeFileSync(
      statePath,
      JSON.stringify({
        sandboxPolicy: {
          network: "off",
          writableRoots: [home],
          maxMemoryMb: 512,
        },
      })
    )
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      sessionDirOverride: sessionRoot,
      mintSessionId: () => "session-1",
    })
    await service.handle("session/create", {}, context as never)
    const policyRecord = await service.handle(
      "sandbox/policy/capture",
      { sessionId: "session-1", commandId: "snapshot-one" },
      context as never
    )
    const changedState = JSON.parse(readFileSync(statePath, "utf8")) as {
      sandboxPolicy: Record<string, unknown> | null
    }
    changedState.sandboxPolicy = { network: "on" }
    writeFileSync(statePath, JSON.stringify(changedState))

    await service.handle(
      "sandbox/policy/restore",
      {
        sessionId: "session-1",
        policyRecordId: String(policyRecord.policyRecordId),
        commandId: "restore-one",
      },
      context as never
    )
    expect(
      await service.handle("sandbox/status", { sessionId: "session-1" }, context as never)
    ).toMatchObject({
      // `policyConfigured` is the old meaning of `enabled`: a ceiling exists.
      // `enabled` now answers whether anything enforces it.
      policyConfigured: true,
      snapshotCount: 1,
      policy: { network: "off", writableRoots: [home], maxMemoryMb: 512 },
    })
    await service.close()
  })

  it("does not report a configured ceiling as an enforcing sandbox", async () => {
    // The bug this pins: `enabled` used to mean `policy !== null`, so a host
    // with no sandbox backend at all answered "enabled" while every tool call
    // ran unconfined. A caller reading that field is asking whether their work
    // is confined, not whether someone filled in a settings form.
    const { setOsSandboxExec, __resetOsSandboxBridgeForTesting } =
      await import("@/lib/sandbox/os-exec-bridge")
    const { __resetCodeSandboxStatus } = await import("@/lib/ai/code-mode/sandbox-status")
    const sessionRoot = path.join(home, "sessions")
    const statePath = path.join(sessionRoot, "session-1", "rpc-state.json")
    mkdirSync(path.dirname(statePath), { recursive: true })
    writeFileSync(
      statePath,
      JSON.stringify({ sandboxPolicy: { network: "off", writableRoots: [home] } })
    )
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      sessionDirOverride: sessionRoot,
      mintSessionId: () => "session-1",
    })
    await service.handle("session/create", {}, context as never)

    try {
      __resetCodeSandboxStatus()
      setOsSandboxExec({
        execute: async () => {
          throw new Error("not used")
        },
        probe: async () => ({ confined: false, backend: "", detail: "helper not found" }),
      })
      expect(
        await service.handle("sandbox/status", { sessionId: "session-1" }, context as never)
      ).toMatchObject({ enabled: false, policyConfigured: true, detail: "helper not found" })

      __resetCodeSandboxStatus()
      setOsSandboxExec({
        execute: async () => {
          throw new Error("not used")
        },
        probe: async () => ({ confined: true, backend: "macos-sandbox-exec", detail: "ok" }),
      })
      expect(
        await service.handle("sandbox/status", { sessionId: "session-1" }, context as never)
      ).toMatchObject({ enabled: true, policyConfigured: true, backend: "macos-sandbox-exec" })
    } finally {
      __resetOsSandboxBridgeForTesting()
      __resetCodeSandboxStatus()
      await service.close()
    }
  })

  it("binds the persisted ceiling before a turn can dispatch tools", async () => {
    const sessionRoot = path.join(home, "sessions")
    const statePath = path.join(sessionRoot, "session-1", "rpc-state.json")
    mkdirSync(path.dirname(statePath), { recursive: true })
    writeFileSync(
      statePath,
      JSON.stringify({ sandboxPolicy: { network: "off", writableRoots: [home] } })
    )
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      sessionDirOverride: sessionRoot,
      mintSessionId: () => "session-1",
      runTurn: async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => ({
        result: {
          schemaVersion: 1 as const,
          type: "result" as const,
          status: "completed" as const,
          sessionId: params.sessionId ?? "session-1",
          runId: "run-1",
          turnId: "turn-1",
          attemptId: "attempt-1",
          text: "done",
          backend: "builtin",
          model: "test-model",
          capabilities: ["session.resume"],
          session: { persisted: true, turnCount: 0 },
        },
        envelopes: [],
      }),
    })
    await service.handle("session/create", {}, context as never)
    await service.handle("turn/run", { sessionId: "session-1", input: "hi" }, context as never)

    // `plugin-tool-dispatch` resolves the placement synchronously by session
    // id, so the bind must have settled before the turn started — otherwise the
    // first tool call runs against the unpoliced host default.
    const ref = sandboxSessionRuntime.activeRefForSession("session-1")
    expect(ref).toBeDefined()
    expect(() => sandboxSessionRuntime.assertWritablePath(ref!, "/etc/passwd")).toThrow(
      /outside the configured writable roots/
    )
    // Computer Use is the host/local placement on this rail, not a refusal.
    await expect(sandboxSessionRuntime.decorateComputerUseContext(ref!, {})).resolves.toEqual({})
    await service.close()
  })

  it("reports a restore whose rebind failed instead of acknowledging it", async () => {
    const sessionRoot = path.join(home, "sessions")
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      sessionDirOverride: sessionRoot,
      mintSessionId: () => "session-1",
    })
    await service.handle("session/create", {}, context as never)
    const policyRecord = await service.handle(
      "sandbox/policy/capture",
      { sessionId: "session-1", commandId: "snapshot-one" },
      context as never
    )
    const bindSpy = jest
      .spyOn(sandboxSessionRuntime, "bindSession")
      .mockRejectedValueOnce(new Error("adapter refused"))

    try {
      await expect(
        service.handle(
          "sandbox/policy/restore",
          {
            sessionId: "session-1",
            policyRecordId: String(policyRecord.policyRecordId),
            commandId: "restore-one",
          },
          context as never
        )
      ).rejects.toThrow(/could not be bound/)
    } finally {
      bindSpy.mockRestore()
    }
    await service.close()
  })

  it("streams redacted RPC traces and queries durable audit records", async () => {
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      mintSessionId: () => "session-1",
      now: (() => {
        let value = 1_000
        return () => (value += 5)
      })(),
    })
    await service.handle("session/create", {}, context as never)
    const subscription = await service.handle(
      "trace/subscribe",
      { sessionId: "session-1" },
      context as never
    )
    await service.handle("session/state", { sessionId: "session-1" }, context as never)
    await new Promise((resolve) => setImmediate(resolve))

    // Audit rows no longer masquerade as spans on the trace stream.
    const traceEvents = context.emit.mock.calls.filter(([method]) => method === "trace/event")
    expect(traceEvents).toHaveLength(0)
    void subscription
    const audit = await service.handle(
      "audit/query",
      { sessionId: "session-1", limit: 100 },
      context as never
    )
    expect((audit.entries as Array<{ method: string }>).map((entry) => entry.method)).toEqual(
      expect.arrayContaining(["trace/subscribe", "session/state"])
    )
    expect(JSON.stringify(audit)).not.toContain("prompt")
    expect(
      await service.handle(
        "trace/export",
        { sessionId: "session-1", format: "json" },
        context as never
      )
    ).toMatchObject({ redacted: true, format: "json", spans: expect.any(Array) })
    await service.close()
  })

  it("hands the turn the RPC span's own trace context so its spans nest under it", async () => {
    const seen: UnifiedTurnParams[] = []
    const runTurn = jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
      seen.push(params)
      return {
        result: {
          schemaVersion: 1,
          type: "result",
          status: "completed",
          sessionId: params.sessionId ?? "session-1",
          runId: "run-1",
          turnId: "turn-1",
          attemptId: "attempt-1",
          text: "ok",
          backend: "builtin",
          model: "test-model",
          capabilities: [],
          session: { persisted: true },
        },
        envelopes: [],
      }
    })
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      runTurn,
      mintSessionId: () => "session-1",
    })
    await service.handle("session/create", {}, context as never)
    for (const commandId of ["turn-a", "turn-b"]) {
      await service.handle(
        "turn/run",
        { sessionId: "session-1", input: "hi", commandId },
        context as never
      )
    }
    const exported = (await service.handle(
      "trace/export",
      { sessionId: "session-1", format: "json" },
      context as never
    )) as { spans: Array<{ traceId: string; spanId: string; surface: string }> }
    const roots = exported.spans.filter((span) => span.surface === "agent-rpc")
    expect(roots).toHaveLength(2)
    expect(seen.map((params) => params.trace)).toEqual(
      roots.map((span) => ({ traceId: span.traceId, rootSpanId: span.spanId }))
    )
    // Each turn is its own trace: the second never inherits the first's.
    expect(seen[0]!.trace!.traceId).not.toBe(seen[1]!.trace!.traceId)
    await service.close()
  })

  it("routes ask_user through durable RPC elicitation settlement", async () => {
    let handler!: (request: PluginToolExecRequest) => Promise<PluginToolExecResponse>
    let raised!: () => void
    const elicitationRaised = new Promise<void>((resolve) => {
      raised = resolve
    })
    const runTurn = jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
      const unsubscribe = await params.subscribePluginTools?.()
      raised()
      const response = await handler({
        type: "plugin_tool_exec",
        sessionId: params.sessionId ?? "session-1",
        toolUseId: "question-1",
        name: "ask_user",
        args: {
          question: "Continue?",
          options: [{ value: "yes", label: "Yes" }],
        },
      })
      unsubscribe?.()
      return {
        result: {
          schemaVersion: 1,
          type: "result",
          status: "completed",
          sessionId: params.sessionId ?? "session-1",
          runId: "run-1",
          turnId: "turn-1",
          attemptId: "attempt-1",
          text: String(response.result),
          backend: "builtin",
          model: "test-model",
          capabilities: [],
          session: { persisted: true },
        },
        envelopes: [],
      }
    })
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      runTurn,
      mintSessionId: () => "session-1",
      subscribePluginTools: async (nextHandler) => {
        handler = nextHandler
        return () => undefined
      },
    })
    await service.handle("session/create", {}, context as never)
    const turn = service.handle(
      "turn/run",
      { sessionId: "session-1", input: "ask", commandId: "run-one" },
      context as never
    )
    await elicitationRaised
    await new Promise((resolve) => setImmediate(resolve))
    expect(
      await service.handle("session/state", { sessionId: "session-1" }, context as never)
    ).toMatchObject({
      status: "waiting",
      pendingElicitations: [{ requestId: "question-1", prompt: "Continue?" }],
    })

    await service.handle(
      "elicitation/respond",
      {
        sessionId: "session-1",
        requestId: "question-1",
        response: { kind: "submit", value: { selected: ["yes"], text: "" } },
        commandId: "answer-one",
      },
      context as never
    )
    await expect(turn).resolves.toMatchObject({
      status: "completed",
      result: { text: "Selected: Yes" },
    })
    await service.close()
  })

  it("surfaces unresolved permissions as recovery-required after restart", async () => {
    let permissionRequested!: () => void
    const requested = new Promise<void>((resolve) => {
      permissionRequested = resolve
    })
    let runCount = 0
    const runTurn = jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
      runCount += 1
      if (runCount === 2) {
        expect(params.prompt).toBe("write")
        expect(params.recoveryIdentity).toEqual({
          runId: "run-1",
          turnId: "turn-1",
          attempt: 1,
        })
        await expect(
          params.gate({
            type: "permission_request",
            sessionId: params.sessionId ?? "session-1",
            requestId: "permission-replayed",
            toolUseID: "tool-use-replayed",
            toolName: "write_file",
            input: { path: "a.txt" },
          })
        ).resolves.toEqual({ decision: "deny", message: "restart-safe" })
        return {
          result: {
            schemaVersion: 1,
            type: "result",
            status: "completed",
            sessionId: params.sessionId ?? "session-1",
            runId: "run-1",
            turnId: "turn-1",
            attemptId: "turn-1:a1",
            text: "resumed",
            backend: "builtin",
            model: "test-model",
            capabilities: ["session.resume"],
            session: { persisted: true },
          },
          envelopes: [],
        }
      }
      params.onEnvelope?.({
        schemaVersion: 1,
        eventId: "session-1:turn-1:turn-1:a0:0",
        sequence: 0,
        sessionId: params.sessionId ?? "session-1",
        runId: "run-1",
        turnId: "turn-1",
        attemptId: "turn-1:a0",
        hostRef: "test",
        runtime: "builtin",
        timestamp: new Date(0).toISOString(),
        event: { kind: "lifecycle", phase: "started" },
      })
      permissionRequested()
      await params.gate({
        type: "permission_request",
        sessionId: params.sessionId ?? "session-1",
        requestId: "permission-1",
        toolUseID: "tool-use-1",
        toolName: "write_file",
        input: { path: "a.txt" },
      })
      throw new Error("host stopped")
    })
    const config = { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" }
    const first = createAgentRuntimeService({
      config,
      home,
      runTurn,
      mintSessionId: () => "session-1",
    })
    await first.handle("session/create", {}, context as never)
    void Promise.resolve(
      first.handle(
        "turn/run",
        { sessionId: "session-1", input: "write", commandId: "run-one" },
        context as never
      )
    ).catch(() => undefined)
    await requested
    await new Promise((resolve) => setImmediate(resolve))

    await first.close()

    const restarted = createAgentRuntimeService({ config, home, runTurn })
    const state = await restarted.handle(
      "session/state",
      { sessionId: "session-1" },
      context as never
    )
    expect(state).toMatchObject({
      status: "recovery_required",
      recoveryRequired: true,
      pendingPermissions: [{ requestId: "permission-1", toolName: "write_file" }],
    })
    await expect(
      restarted.handle(
        "turn/run",
        { sessionId: "session-1", input: "again", commandId: "run-two" },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "recovery_required" } })

    const settled = await restarted.handle(
      "permission/respond",
      {
        sessionId: "session-1",
        requestId: "permission-1",
        decision: { kind: "reject", reason: "restart-safe" },
        commandId: "permission-command",
      },
      context as never
    )
    expect(settled).toMatchObject({ recovered: true, resumeScheduled: true })
    await restarted.handle(
      "turn/wait",
      { sessionId: "session-1", timeoutMs: 1_000 },
      context as never
    )
    expect(runTurn).toHaveBeenCalledTimes(2)
    expect(
      await restarted.handle("session/state", { sessionId: "session-1" }, context as never)
    ).toMatchObject({ status: "idle", recoveryRequired: false, pendingPermissions: [] })

    await restarted.close()
  })

  it("a fenced session rebuilt after a restart never resumes its suspended turn or reopens its fence", async () => {
    let permissionRequested!: () => void
    const requested = new Promise<void>((resolve) => {
      permissionRequested = resolve
    })
    const runTurn = jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
      params.onEnvelope?.({
        schemaVersion: 1,
        eventId: "session-1:turn-1:turn-1:a0:0",
        sequence: 0,
        sessionId: params.sessionId ?? "session-1",
        runId: "run-1",
        turnId: "turn-1",
        attemptId: "turn-1:a0",
        hostRef: "test",
        runtime: "builtin",
        timestamp: new Date(0).toISOString(),
        event: { kind: "lifecycle", phase: "started" },
      })
      permissionRequested()
      await params.gate({
        type: "permission_request",
        sessionId: params.sessionId ?? "session-1",
        requestId: "permission-1",
        toolUseID: "tool-use-1",
        toolName: "write_file",
        input: { path: "a.txt" },
      })
      throw new Error("host stopped")
    })
    const config = { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" }
    const fence = { childRunId: "child-1", dispatchEpoch: 2, leaseTtlMs: 60_000 }
    const first = createAgentRuntimeService({
      config,
      home,
      runTurn,
      mintSessionId: () => "session-1",
    })
    await first.handle("session/create", {}, context as never)
    void Promise.resolve(
      first.handle(
        "turn/run",
        { sessionId: "session-1", input: "write", commandId: "run-one", fence },
        context as never
      )
    ).catch(() => undefined)
    await requested
    await new Promise((resolve) => setImmediate(resolve))
    await first.close()

    const restarted = createAgentRuntimeService({ config, home, runTurn })
    expect(
      await restarted.handle("session/state", { sessionId: "session-1" }, context as never)
    ).toMatchObject({ status: "idle", recoveryRequired: false, pendingPermissions: [] })
    await expect(
      restarted.handle(
        "permission/respond",
        {
          sessionId: "session-1",
          requestId: "permission-1",
          decision: { kind: "approve" },
          commandId: "permission-command",
        },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "usage_error" } })
    await expect(
      restarted.handle(
        "dispatch/renew",
        { sessionId: "session-1", commandId: "renew-after-restart", ...fence },
        context as never
      )
    ).resolves.toMatchObject({ renewed: false })
    await expect(
      restarted.handle(
        "turn/run",
        { sessionId: "session-1", input: "again", commandId: "run-two", fence },
        context as never
      )
    ).rejects.toThrow("admission")
    await expect(
      restarted.handle(
        "turn/run",
        { sessionId: "session-1", input: "unfenced", commandId: "run-three" },
        context as never
      )
    ).rejects.toThrow("admission")
    expect(restarted.admitWorkerTool?.("session-1")).toMatchObject({
      allowed: false,
      childRunId: "child-1",
      dispatchEpoch: 2,
      leaseTtlMs: 0,
    })
    expect(runTurn).toHaveBeenCalledTimes(1)
    await restarted.close()
  })

  it("closing and reopening a fenced session never grants its epoch a fresh lease", async () => {
    const fixture = fencedFixture()
    const { running } = await fixture.start()
    fixture.finish()
    await running
    await fixture.service.handle(
      "session/close",
      { sessionId: "session-1", commandId: "close" },
      context as never
    )
    await expect(
      fixture.service.handle(
        "turn/run",
        { sessionId: "session-1", input: "again", commandId: "again", fence: fixture.fence },
        context as never
      )
    ).rejects.toThrow("admission")
    await expect(
      fixture.service.handle(
        "dispatch/renew",
        { sessionId: "session-1", commandId: "renew-after-close", ...fixture.fence },
        context as never
      )
    ).resolves.toMatchObject({ renewed: false })
    expect(fixture.runTurn).toHaveBeenCalledTimes(1)
    await fixture.service.close()
  })

  it("replays a recovered client-tool result after a host restart", async () => {
    let runCount = 0
    const runTurn = jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
      runCount += 1
      params.onEnvelope?.({
        schemaVersion: 1,
        eventId: `session-1:turn-1:turn-1:a${runCount - 1}:0`,
        sequence: 0,
        sessionId: params.sessionId ?? "session-1",
        runId: "run-1",
        turnId: "turn-1",
        attemptId: `turn-1:a${runCount - 1}`,
        hostRef: "test",
        runtime: "builtin",
        timestamp: new Date(0).toISOString(),
        event: { kind: "lifecycle", phase: "started" },
      })
      const tool = mockRegisteredPluginTools.get("save_record")
      expect(tool).toBeDefined()
      const output = await tool!.execute(
        { id: "record-1" },
        {
          sessionId: params.sessionId,
          messageId: runCount === 1 ? "tool-call-1" : "tool-call-replayed",
          config: {},
        }
      )
      return {
        result: {
          schemaVersion: 1,
          type: "result",
          status: "completed",
          sessionId: params.sessionId ?? "session-1",
          runId: "run-1",
          turnId: "turn-1",
          attemptId: `turn-1:a${runCount - 1}`,
          text: JSON.stringify(output),
          backend: "builtin",
          model: "test-model",
          capabilities: ["session.resume"],
          session: { persisted: true },
        },
        envelopes: [],
      }
    })
    context.requestClient.mockRejectedValueOnce(new Error("host stopped"))
    const config = { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" }
    const registration = {
      handlerId: "save-handler",
      name: "save_record",
      description: "Save one record",
      inputSchema: { type: "object" },
      sideEffect: "idempotent" as const,
    }
    const first = createAgentRuntimeService({
      config,
      home,
      runTurn,
      mintSessionId: () => "session-1",
    })
    await first.handle("session/create", {}, context as never)
    await first.handle("tool/register", registration, context as never)
    await expect(
      first.handle(
        "turn/run",
        { sessionId: "session-1", input: "save", commandId: "run-one" },
        context as never
      )
    ).rejects.toThrow("host stopped")
    await first.close()

    const restarted = createAgentRuntimeService({ config, home, runTurn })
    await restarted.handle("tool/register", registration, context as never)
    expect(
      await restarted.handle("session/state", { sessionId: "session-1" }, context as never)
    ).toMatchObject({
      status: "recovery_required",
      pendingExternalTools: [{ requestId: "tool-call-1", toolName: "save_record" }],
    })

    const settled = await restarted.handle(
      "externalTool/respond",
      {
        sessionId: "session-1",
        requestId: "tool-call-1",
        response: { kind: "result", value: { saved: true } },
        commandId: "tool-response-one",
      },
      context as never
    )
    expect(settled).toMatchObject({ recovered: true, resumeScheduled: true })
    await restarted.handle(
      "turn/wait",
      { sessionId: "session-1", timeoutMs: 1_000 },
      context as never
    )
    expect(runTurn).toHaveBeenCalledTimes(2)
    expect(context.requestClient).toHaveBeenCalledTimes(1)
    expect(
      await restarted.handle("session/state", { sessionId: "session-1" }, context as never)
    ).toMatchObject({ status: "idle", recoveryRequired: false, pendingExternalTools: [] })
    await restarted.close()
  })

  it("resumes a suspended elicitation with the stored response after restart", async () => {
    let handler!: (request: PluginToolExecRequest) => Promise<PluginToolExecResponse>
    let elicitationRequested!: () => void
    const requested = new Promise<void>((resolve) => {
      elicitationRequested = resolve
    })
    let runCount = 0
    const askArgs = {
      question: "Continue?",
      options: [{ value: "yes", label: "Yes" }],
    }
    const runTurn = jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
      runCount += 1
      params.onEnvelope?.({
        schemaVersion: 1,
        eventId: `session-1:turn-1:turn-1:a${runCount - 1}:0`,
        sequence: 0,
        sessionId: params.sessionId ?? "session-1",
        runId: "run-1",
        turnId: "turn-1",
        attemptId: `turn-1:a${runCount - 1}`,
        hostRef: "test",
        runtime: "builtin",
        timestamp: new Date(0).toISOString(),
        event: { kind: "lifecycle", phase: "started" },
      })
      const unsubscribe = await params.subscribePluginTools?.()
      if (runCount === 1) elicitationRequested()
      else {
        expect(params.recoveryIdentity).toEqual({ runId: "run-1", turnId: "turn-1", attempt: 1 })
      }
      const response = await handler({
        type: "plugin_tool_exec",
        sessionId: params.sessionId ?? "session-1",
        toolUseId: runCount === 1 ? "question-1" : "question-replayed",
        name: "ask_user",
        args: askArgs,
      })
      unsubscribe?.()
      if (runCount === 1) throw new Error("host stopped")
      expect(response.result).toBe("Selected: Yes")
      return {
        result: {
          schemaVersion: 1,
          type: "result",
          status: "completed",
          sessionId: params.sessionId ?? "session-1",
          runId: "run-1",
          turnId: "turn-1",
          attemptId: "turn-1:a1",
          text: String(response.result),
          backend: "builtin",
          model: "test-model",
          capabilities: ["session.resume"],
          session: { persisted: true },
        },
        envelopes: [],
      }
    })
    const config = { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" }
    const subscribePluginTools = async (
      nextHandler: (request: PluginToolExecRequest) => Promise<PluginToolExecResponse>
    ) => {
      handler = nextHandler
      return () => undefined
    }
    const first = createAgentRuntimeService({
      config,
      home,
      runTurn,
      mintSessionId: () => "session-1",
      subscribePluginTools,
    })
    await first.handle("session/create", {}, context as never)
    void Promise.resolve(
      first.handle(
        "turn/run",
        { sessionId: "session-1", input: "ask", commandId: "run-one" },
        context as never
      )
    ).catch(() => undefined)
    await requested
    await new Promise((resolve) => setImmediate(resolve))
    await first.close()

    const restarted = createAgentRuntimeService({ config, home, runTurn, subscribePluginTools })
    expect(
      await restarted.handle("session/state", { sessionId: "session-1" }, context as never)
    ).toMatchObject({
      status: "recovery_required",
      pendingElicitations: [{ requestId: "question-1", prompt: "Continue?" }],
    })
    await expect(
      restarted.handle(
        "elicitation/respond",
        {
          sessionId: "session-1",
          requestId: "question-1",
          response: { kind: "submit", value: { selected: ["yes"], text: "" } },
          commandId: "answer-one",
        },
        context as never
      )
    ).resolves.toMatchObject({ recovered: true, resumeScheduled: true })
    await restarted.handle(
      "turn/wait",
      { sessionId: "session-1", timeoutMs: 1_000 },
      context as never
    )
    expect(runTurn).toHaveBeenCalledTimes(2)
    expect(
      await restarted.handle("session/state", { sessionId: "session-1" }, context as never)
    ).toMatchObject({ status: "idle", recoveryRequired: false, pendingElicitations: [] })
    await restarted.close()
  })
  // ---- ADR-0142 Phase 1: replay bounds, subtree scoping, releasable traces ----

  /** Minimal turn that emits `count` envelopes and completes. */
  function emittingTurn(count: number, sessionId = "session-1") {
    return jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
      const envelopes: AgentEventEnvelope[] = []
      for (let index = 0; index < count; index += 1) {
        const envelope = {
          schemaVersion: 1 as const,
          eventId: `${sessionId}:turn-1:attempt-1:${index}`,
          sequence: index,
          sessionId,
          runId: "run-1",
          attemptId: "attempt-1",
          turnId: "turn-1",
          timestamp: new Date(index).toISOString(),
          hostRef: "test",
          runtime: "builtin",
          event: { kind: "lifecycle", phase: "started" },
        } satisfies AgentEventEnvelope
        envelopes.push(envelope)
        params.onEnvelope?.(envelope)
      }
      // The real runtime persists as it emits; the mock has to do the same or
      // there is no event log for `session/entries` to page.
      if (envelopes.length > 0 && params.store) {
        const handle = params.store.open(sessionId, { writable: true })
        if (handle.ok) {
          handle.value.append(envelopes)
          handle.value.close()
        }
      }
      return {
        result: {
          schemaVersion: 1 as const,
          type: "result" as const,
          status: "completed" as const,
          sessionId: params.sessionId ?? sessionId,
          runId: "run-1",
          turnId: "turn-1",
          attemptId: "attempt-1",
          text: "done",
          backend: "builtin",
          model: "test-model",
          capabilities: [],
          session: { persisted: true, turnCount: 1 },
        },
        envelopes,
      }
    })
  }

  function makeService(runTurn: ReturnType<typeof emittingTurn>, mintSessionId?: () => string) {
    return createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test-model" },
      home,
      runTurn,
      ...(mintSessionId ? { mintSessionId } : {}),
    })
  }

  it("reports the head cursor on every entries page so replay can be bounded", async () => {
    const service = makeService(emittingTurn(3), () => "session-1")
    await service.handle("session/create", {}, context as never)
    await service.handle(
      "turn/run",
      { sessionId: "session-1", input: "go", commandId: "run-1" },
      context as never
    )

    const firstPage = (await service.handle(
      "session/entries",
      { sessionId: "session-1", limit: 1 },
      context as never
    )) as { entries: unknown[]; nextEventId?: string; headEventId?: string }

    expect(firstPage.entries).toHaveLength(1)
    // The head is the newest persisted event, not the end of this page.
    expect(firstPage.headEventId).toBe("session-1:turn-1:attempt-1:2")
    expect(firstPage.nextEventId).toBe("session-1:turn-1:attempt-1:0")

    const full = (await service.handle(
      "session/entries",
      { sessionId: "session-1" },
      context as never
    )) as { entries: unknown[]; headEventId?: string; nextEventId?: string }
    expect(full.entries).toHaveLength(3)
    expect(full.headEventId).toBe("session-1:turn-1:attempt-1:2")
    expect(full.nextEventId).toBeUndefined()
    await service.close()
  })

  it("omits the head cursor for a session that has no events yet", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    await service.handle("session/create", {}, context as never)
    const page = (await service.handle(
      "session/entries",
      { sessionId: "session-1" },
      context as never
    )) as { entries: unknown[]; headEventId?: string }
    expect(page.entries).toEqual([])
    expect(page.headEventId).toBeUndefined()
    await service.close()
  })

  it("clamps an oversized entries limit to the announced replay ceiling", async () => {
    const service = makeService(emittingTurn(2), () => "session-1")
    await service.handle("session/create", {}, context as never)
    await service.handle(
      "turn/run",
      { sessionId: "session-1", input: "go", commandId: "run-1" },
      context as never
    )
    const page = (await service.handle(
      "session/entries",
      { sessionId: "session-1", limit: 10_000 },
      context as never
    )) as { entries: unknown[] }
    expect(page.entries).toHaveLength(2)
    await service.close()
  })

  it("scopes session/tree to one subtree and keeps the forest on session/forest", async () => {
    let next = 0
    const ids = ["session-a", "session-b"]
    const service = makeService(emittingTurn(0), () => ids[next++] ?? `session-${next}`)
    await service.handle("session/create", { name: "a" }, context as never)
    await service.handle("session/create", { name: "b" }, context as never)
    const forked = (await service.handle(
      "session/fork",
      { sessionId: "session-a", name: "a-fork", commandId: "fork-1" },
      context as never
    )) as { sessionId: string }

    const subtree = (await service.handle(
      "session/tree",
      { sessionId: "session-a" },
      context as never
    )) as { roots: { sessionId: string; children: { sessionId: string }[] }[] }
    expect(subtree.roots).toHaveLength(1)
    expect(subtree.roots[0]!.sessionId).toBe("session-a")
    expect(subtree.roots[0]!.children.map((child) => child.sessionId)).toEqual([forked.sessionId])

    const forest = (await service.handle("session/forest", {}, context as never)) as {
      roots: { sessionId: string }[]
    }
    expect(forest.roots.map((root) => root.sessionId).sort()).toEqual(["session-a", "session-b"])
    await service.close()
  })

  it("refuses a tree request for a session it does not have", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    await expect(
      service.handle("session/tree", { sessionId: "nope" }, context as never)
    ).rejects.toMatchObject({ structuredError: { code: "session_not_found" } })
    await service.close()
  })

  it("stops delivering spans once a trace subscription is released", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    const subscribed = (await service.handle("trace/subscribe", {}, context as never)) as {
      subscriptionId: string
    }
    await service.handle("session/create", {}, context as never)
    await service.handle(
      "turn/run",
      { sessionId: "session-1", input: "go", commandId: "run-1" },
      context as never
    )
    await new Promise((resolve) => setImmediate(resolve))
    const delivered = context.emit.mock.calls.filter(([method]) => method === "trace/event")
    expect(delivered.length).toBeGreaterThan(0)
    // Redacted by default: no prompt or completion text on the wire.
    const span = (delivered[0]![1] as { span: Record<string, unknown> }).span
    expect(span).toMatchObject({ operationName: "invoke_agent", surface: "agent-rpc" })
    expect(span.inputPreview).toBeUndefined()
    expect(span.outputPreview).toBeUndefined()
    expect(span.metadata).toMatchObject({ redacted: true })

    await expect(
      service.handle(
        "trace/unsubscribe",
        { subscriptionId: subscribed.subscriptionId },
        context as never
      )
    ).resolves.toEqual({ ok: true })

    context.emit.mockClear()
    await service.handle(
      "turn/run",
      { sessionId: "session-1", input: "again", commandId: "run-2" },
      context as never
    )
    await new Promise((resolve) => setImmediate(resolve))
    expect(context.emit.mock.calls.filter(([method]) => method === "trace/event")).toHaveLength(0)
    await service.close()
  })

  it("hands content to a subscriber that opted in, through the PII gate", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    await service.handle("trace/subscribe", { includeContent: true }, context as never)
    await service.handle("session/create", {}, context as never)
    await service.handle(
      "turn/run",
      { sessionId: "session-1", input: "summarise the changelog", commandId: "run-1" },
      context as never
    )
    await new Promise((resolve) => setImmediate(resolve))
    const delivered = context.emit.mock.calls.filter(([method]) => method === "trace/event")
    const span = (delivered.at(-1)![1] as { span: Record<string, unknown> }).span
    expect(span.inputPreview).toBe("summarise the changelog")
    await service.close()
  })

  it("drops a preview that fails the PII gate even when content was requested", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    await service.handle("trace/subscribe", { includeContent: true }, context as never)
    await service.handle("session/create", {}, context as never)
    await service.handle(
      "turn/run",
      {
        sessionId: "session-1",
        input: "mail alice@example.com about the release",
        commandId: "run-1",
      },
      context as never
    )
    await new Promise((resolve) => setImmediate(resolve))
    const delivered = context.emit.mock.calls.filter(([method]) => method === "trace/event")
    const span = (delivered.at(-1)![1] as { span: Record<string, unknown> }).span
    expect(span.inputPreview).toBeUndefined()
    expect(span.metadata).toMatchObject({ inputPreviewBlocked: "pii-gate" })
    await service.close()
  })

  it("exports spans as JSON and as OTLP JSON", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    await service.handle("session/create", {}, context as never)
    await service.handle(
      "turn/run",
      { sessionId: "session-1", input: "go", commandId: "run-1" },
      context as never
    )

    const json = (await service.handle(
      "trace/export",
      { sessionId: "session-1", format: "json" },
      context as never
    )) as { format: string; spans: unknown[]; redacted: boolean; audit: unknown }
    expect(json).toMatchObject({ format: "json", redacted: true })
    expect(json.spans.length).toBeGreaterThan(0)
    expect(json.audit).toBeDefined()

    const otlp = (await service.handle(
      "trace/export",
      { sessionId: "session-1", format: "otlp-json" },
      context as never
    )) as { format: string; resourceSpans?: unknown[] }
    expect(otlp.format).toBe("otlp-json")
    expect(Array.isArray(otlp.resourceSpans)).toBe(true)
    await service.close()
  })

  it("refuses an unknown trace export format rather than silently using JSON", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    await expect(
      service.handle("trace/export", { format: "csv" } as never, context as never)
    ).rejects.toMatchObject({ structuredError: { code: "unsupported_capability" } })
    await service.close()
  })

  it("refuses a new trace subscription past the ceiling instead of growing without bound", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    for (let index = 0; index < 64; index += 1) {
      await service.handle("trace/subscribe", {}, context as never)
    }
    await expect(service.handle("trace/subscribe", {}, context as never)).rejects.toMatchObject({
      structuredError: { code: "usage_error" },
    })
    await service.close()
  })

  it("refuses a turn that carries attachments instead of dropping them", async () => {
    const runTurn = emittingTurn(0)
    const service = makeService(runTurn, () => "session-1")
    await service.handle("session/create", {}, context as never)
    await expect(
      service.handle(
        "turn/run",
        {
          sessionId: "session-1",
          input: { prompt: "review this", attachments: [{ path: "/tmp/a.png" }] },
          commandId: "run-1",
        },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "usage_error" } })
    expect(runTurn).not.toHaveBeenCalled()
    await service.close()
  })

  it("declares only versioned capabilities, and worker dispatch only when configured", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    const unversioned = service.capabilities.filter(
      (capability) => !/^[a-z][a-z0-9-]*-v\d+$/.test(capability)
    )
    expect(unversioned).toEqual([])
    expect(service.capabilities).toContain("event-replay-v2")
    expect(service.capabilities).toContain("trace-unsubscribe-v1")
    expect(service.capabilities).toContain("session-forest-v1")
    expect(service.capabilities).toContain("callback-attribution-v1")
    // The old flat names are gone, and the misleading one in particular.
    expect(service.capabilities).not.toContain("sandbox-policy-snapshots")
    expect(service.capabilities).not.toContain("worker-dispatch-v1")
    await service.close()
  })

  it("attributes a client hook to the turn that fired it, not the first busy session", async () => {
    const fired: Array<Record<string, unknown>> = []
    context.requestClient.mockImplementation(async (_method: string, params: unknown) => {
      fired.push(params as Record<string, unknown>)
      return { ok: true, output: undefined }
    })

    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })

    const runTurn = jest.fn(async (params: UnifiedTurnParams): Promise<UnifiedTurnResult> => {
      const sessionId = params.sessionId ?? "session-1"
      const envelope = {
        schemaVersion: 1 as const,
        eventId: `${sessionId}:turn-1:attempt-1:0`,
        sequence: 0,
        sessionId,
        runId: `run-${sessionId}`,
        attemptId: `attempt-${sessionId}`,
        turnId: "turn-1",
        timestamp: new Date(0).toISOString(),
        hostRef: "test",
        runtime: "builtin",
        event: { kind: "lifecycle", phase: "started" },
      } satisfies AgentEventEnvelope
      params.onEnvelope?.(envelope)
      // The slow session stays inside its turn while the fast one fires a hook,
      // which is exactly the window the "first busy session" heuristic got wrong.
      if (sessionId === "session-slow") await slowGate
      const hooks = mockRegisteredHooks.get("rpc-client-hook:handler-1")
      await hooks?.PreToolUse?.({ toolName: "read_file" })
      return {
        result: {
          schemaVersion: 1 as const,
          type: "result" as const,
          status: "completed" as const,
          sessionId,
          runId: `run-${sessionId}`,
          turnId: "turn-1",
          attemptId: `attempt-${sessionId}`,
          text: "done",
          backend: "builtin",
          model: "test-model",
          capabilities: [],
          session: { persisted: true, turnCount: 1 },
        },
        envelopes: [envelope],
      }
    })

    let next = 0
    const ids = ["session-slow", "session-fast"]
    const service = makeService(
      runTurn as unknown as ReturnType<typeof emittingTurn>,
      () => ids[next++] ?? `session-${next}`
    )
    await service.handle("session/create", {}, context as never)
    await service.handle("session/create", {}, context as never)
    await service.handle(
      "hook/register",
      {
        handlerId: "handler-1",
        name: "pre-tool",
        event: "PreToolUse",
        timeoutPolicy: "continue",
      },
      context as never
    )

    const slow = service.handle(
      "turn/run",
      { sessionId: "session-slow", input: "slow", commandId: "run-slow" },
      context as never
    )
    // Let the slow turn get inside runTurn and mark itself busy first.
    await new Promise((resolve) => setTimeout(resolve, 5))
    await service.handle(
      "turn/run",
      { sessionId: "session-fast", input: "fast", commandId: "run-fast" },
      context as never
    )
    releaseSlow()
    await slow

    expect(fired).toHaveLength(2)
    const fast = fired.find((entry) => entry.sessionId === "session-fast")
    const slowFired = fired.find((entry) => entry.sessionId === "session-slow")
    expect(fast).toMatchObject({ runId: "run-session-fast", attemptId: "attempt-session-fast" })
    expect(slowFired).toMatchObject({
      runId: "run-session-slow",
      attemptId: "attempt-session-slow",
    })
    await service.close()
  })
  // ---- ADR-0142 Phase 3: host-persisted agent definitions --------------------

  const AGENT = { name: "Release bot", composition: { presetId: "coding" } }

  it("creates, reads, versions and archives agent definitions over RPC", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")

    const created = (await service.handle(
      "agent/create",
      { definition: AGENT, agentId: "release-bot", commandId: "create-1" },
      context as never
    )) as { agentId: string; version: number; definitionDigest: string }
    expect(created).toMatchObject({ agentId: "release-bot", version: 1 })

    const updated = (await service.handle(
      "agent/update",
      {
        agentId: "release-bot",
        expectedVersion: 1,
        changes: { ...AGENT, name: "Release bot v2" },
        commandId: "update-1",
      },
      context as never
    )) as { version: number; name: string }
    expect(updated).toMatchObject({ version: 2, name: "Release bot v2" })

    expect(
      await service.handle("agent/versions", { agentId: "release-bot" }, context as never)
    ).toEqual({ agentId: "release-bot", versions: [1, 2] })

    expect(
      await service.handle("agent/get", { agentId: "release-bot", version: 1 }, context as never)
    ).toMatchObject({ version: 1, name: "Release bot" })

    expect(await service.handle("agent/list", {}, context as never)).toMatchObject({
      agents: [expect.objectContaining({ agentId: "release-bot", latestVersion: 2 })],
    })

    await service.handle("agent/archive", { agentId: "release-bot" }, context as never)
    expect(await service.handle("agent/list", {}, context as never)).toEqual({ agents: [] })
    // An archived version stays readable, because sessions reference it.
    expect(
      await service.handle("agent/get", { agentId: "release-bot", version: 1 }, context as never)
    ).toMatchObject({ version: 1, archivedAt: expect.any(String) })
    await service.close()
  })

  it("reports a stale compare-and-swap as version_conflict", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    await service.handle("agent/create", { definition: AGENT, agentId: "cas" }, context as never)
    await service.handle(
      "agent/update",
      { agentId: "cas", expectedVersion: 1, changes: { ...AGENT, name: "Second" } },
      context as never
    )
    await expect(
      service.handle(
        "agent/update",
        { agentId: "cas", expectedVersion: 1, changes: { ...AGENT, name: "Third" } },
        context as never
      )
    ).rejects.toMatchObject({
      structuredError: {
        code: "version_conflict",
        detail: { expectedVersion: 1, actualVersion: 2 },
      },
    })
    await service.close()
  })

  it("replays durable command receipts for agent mutations across a restart", async () => {
    const first = makeService(emittingTurn(0), () => "session-1")
    const created = await first.handle(
      "agent/create",
      { definition: AGENT, agentId: "receipted", commandId: "create-agent-once" },
      context as never
    )
    await first.close()

    const restarted = makeService(emittingTurn(0), () => "session-1")
    await expect(
      restarted.handle(
        "agent/create",
        {
          definition: { ...AGENT, name: "Must not replace the receipt" },
          agentId: "different-agent",
          commandId: "create-agent-once",
        },
        context as never
      )
    ).resolves.toEqual(created)
    expect(await restarted.handle("agent/list", {}, context as never)).toMatchObject({
      agents: [expect.objectContaining({ agentId: "receipted" })],
    })

    const updated = await restarted.handle(
      "agent/update",
      {
        agentId: "receipted",
        expectedVersion: 1,
        changes: { ...AGENT, name: "Version 2" },
        commandId: "update-agent-once",
      },
      context as never
    )
    await expect(
      restarted.handle(
        "agent/update",
        {
          agentId: "receipted",
          expectedVersion: 2,
          changes: { ...AGENT, name: "Must not become version 3" },
          commandId: "update-agent-once",
        },
        context as never
      )
    ).resolves.toEqual(updated)
    expect(
      await restarted.handle("agent/versions", { agentId: "receipted" }, context as never)
    ).toEqual({ agentId: "receipted", versions: [1, 2] })
    await restarted.close()
  })

  it("freezes the resolved agent version into the session it creates", async () => {
    let next = 0
    const ids = ["session-a", "session-b"]
    const service = makeService(emittingTurn(0), () => ids[next++] ?? `session-${next}`)
    const v1 = (await service.handle(
      "agent/create",
      { definition: AGENT, agentId: "frozen" },
      context as never
    )) as { definitionDigest: string }

    const first = (await service.handle(
      "session/create",
      { agent: { agentId: "frozen" }, commandId: "create-a" },
      context as never
    )) as { sessionId: string; agentBinding: Record<string, unknown> }
    expect(first.agentBinding).toMatchObject({
      agentId: "frozen",
      version: 1,
      definitionDigest: v1.definitionDigest,
      compositionPresetId: "coding",
      compositionDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      executionFingerprint: expect.any(String),
    })

    const v2 = (await service.handle(
      "agent/update",
      { agentId: "frozen", expectedVersion: 1, changes: { ...AGENT, name: "Moved on" } },
      context as never
    )) as { definitionDigest: string }

    const second = (await service.handle(
      "session/create",
      { agent: { agentId: "frozen" }, commandId: "create-b" },
      context as never
    )) as { agentBinding: Record<string, unknown> }
    expect(second.agentBinding).toMatchObject({ version: 2, definitionDigest: v2.definitionDigest })

    // The older session did not follow the update.
    expect(
      await service.handle("session/state", { sessionId: "session-a" }, context as never)
    ).toMatchObject({ agentBinding: { version: 1, definitionDigest: v1.definitionDigest } })
    await service.close()
  })

  it("pins an explicit version rather than resolving latest", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    await service.handle("agent/create", { definition: AGENT, agentId: "pinned" }, context as never)
    await service.handle(
      "agent/update",
      { agentId: "pinned", expectedVersion: 1, changes: { ...AGENT, name: "Newer" } },
      context as never
    )
    const created = (await service.handle(
      "session/create",
      { agent: { agentId: "pinned", version: 1 }, commandId: "create-pinned" },
      context as never
    )) as { agentBinding: Record<string, unknown> }
    expect(created.agentBinding).toMatchObject({ version: 1 })
    await service.close()
  })

  it("lowers appended instructions and composition selection into every turn", async () => {
    const runTurn = emittingTurn(0)
    const service = makeService(runTurn, () => "session-1")
    const outputSchema = { type: "object", properties: { summary: { type: "string" } } }
    await service.handle(
      "agent/create",
      {
        agentId: "lowered",
        definition: {
          ...AGENT,
          composition: { presetId: "coding", authority: "plan", autonomy: "suggest" },
          instructions: { append: "Always include verification evidence." },
          output: { schema: outputSchema, schemaDigest: contentDigest(outputSchema) },
        },
      },
      context as never
    )
    await service.handle(
      "session/create",
      { agent: { agentId: "lowered" }, commandId: "create-lowered" },
      context as never
    )
    await service.handle(
      "turn/run",
      { sessionId: "session-1", input: "ship", commandId: "run-lowered" },
      context as never
    )

    const lowered = runTurn.mock.calls[0]?.[0] as UnifiedTurnParams & {
      compositionSelection?: Record<string, unknown>
    }
    expect(lowered.config.systemPrompt).toBe("Always include verification evidence.")
    expect(lowered.compositionSelection).toEqual({
      presetId: "coding",
      authority: "plan",
      autonomy: "suggest",
    })
    expect(lowered.outputSchema).toEqual(outputSchema)
    await service.close()
  })

  it("keeps the frozen binding across a host restart", async () => {
    const first = makeService(emittingTurn(0), () => "session-1")
    await service_create_agent(first)
    await first.handle(
      "session/create",
      { agent: { agentId: "durable" }, commandId: "create-1" },
      context as never
    )
    await first.close()

    const restarted = makeService(emittingTurn(0), () => "session-1")
    expect(
      await restarted.handle("session/state", { sessionId: "session-1" }, context as never)
    ).toMatchObject({ agentBinding: { agentId: "durable", version: 1 } })
    await restarted.close()
  })

  async function service_create_agent(service: ReturnType<typeof makeService>) {
    await service.handle(
      "agent/create",
      { definition: AGENT, agentId: "durable" },
      context as never
    )
  }

  it("refuses to resolve latest on an archived agent but honours an explicit pin", async () => {
    let next = 0
    const ids = ["session-a", "session-b"]
    const service = makeService(emittingTurn(0), () => ids[next++] ?? `session-${next}`)
    await service.handle(
      "agent/create",
      { definition: AGENT, agentId: "shelved" },
      context as never
    )
    await service.handle("agent/archive", { agentId: "shelved" }, context as never)

    await expect(
      service.handle(
        "session/create",
        { agent: { agentId: "shelved" }, commandId: "create-a" },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "agent_archived" } })

    const pinned = (await service.handle(
      "session/create",
      { agent: { agentId: "shelved", version: 1 }, commandId: "create-b" },
      context as never
    )) as { agentBinding: Record<string, unknown> }
    expect(pinned.agentBinding).toMatchObject({ version: 1 })
    await service.close()
  })

  it("reports an unknown agent instead of creating a session without one", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    await expect(
      service.handle(
        "session/create",
        { agent: { agentId: "ghost" }, commandId: "create-1" },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "agent_not_found" } })
    await service.close()
  })

  it("leaves sessions created without an agent unbound", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    const created = (await service.handle("session/create", {}, context as never)) as Record<
      string,
      unknown
    >
    expect(created.agentBinding).toBeUndefined()
    await service.close()
  })

  it("refuses a definition that would store a credential", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    await expect(
      service.handle(
        "agent/create",
        { definition: { ...AGENT, metadata: { apiKey: "sk-live" } }, agentId: "leaky" },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "usage_error" } })
    await service.close()
  })

  it("declares the authoring capabilities it now implements", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    expect(service.capabilities).toContain("agent-definitions-v1")
    expect(service.capabilities).toContain("agent-session-binding-v1")
    expect(service.methods).toEqual(expect.arrayContaining(["agent/create", "agent/update"]))
    await service.close()
  })
  it("refuses a turn whose agent declares a tool with no registered handler", async () => {
    const runTurn = emittingTurn(0)
    const service = makeService(runTurn, () => "session-1")
    const contract = {
      name: "read_file",
      description: "Read a file",
      inputSchema: { type: "object" },
      sideEffect: "none" as const,
    }
    await service.handle(
      "agent/create",
      {
        definition: {
          ...AGENT,
          toolRefs: [{ ...contract, schemaDigest: computeToolSchemaDigest(contract) }],
        },
        agentId: "tooled",
      },
      context as never
    )
    await service.handle(
      "session/create",
      { agent: { agentId: "tooled" }, commandId: "create-1" },
      context as never
    )

    await expect(
      service.handle(
        "turn/run",
        { sessionId: "session-1", input: "go", commandId: "run-1" },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "handler_unavailable" } })
    expect(runTurn).not.toHaveBeenCalled()
    await service.close()
  })

  it("refuses a turn when the registered handler's schema digest has drifted", async () => {
    const runTurn = emittingTurn(0)
    const service = makeService(runTurn, () => "session-1")
    const contract = {
      name: "read_file",
      description: "Read a file",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      sideEffect: "none" as const,
    }
    await service.handle(
      "agent/create",
      {
        definition: {
          ...AGENT,
          toolRefs: [{ ...contract, schemaDigest: computeToolSchemaDigest(contract) }],
        },
        agentId: "drifted",
      },
      context as never
    )
    // Registered with a *different* input schema than the definition recorded.
    await service.handle(
      "tool/register",
      {
        handlerId: "handler-1",
        name: "read_file",
        description: "Read a file",
        inputSchema: { type: "object", properties: { file: { type: "string" } } },
        sideEffect: "none",
      },
      context as never
    )
    await service.handle(
      "session/create",
      { agent: { agentId: "drifted" }, commandId: "create-1" },
      context as never
    )

    await expect(
      service.handle(
        "turn/run",
        { sessionId: "session-1", input: "go", commandId: "run-1" },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "schema_mismatch" } })
    expect(runTurn).not.toHaveBeenCalled()
    await service.close()
  })

  it("runs the turn once a matching handler is registered", async () => {
    const runTurn = emittingTurn(0)
    const service = makeService(runTurn, () => "session-1")
    const contract = {
      name: "read_file",
      description: "Read a file",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      sideEffect: "none" as const,
    }
    await service.handle(
      "agent/create",
      {
        definition: {
          ...AGENT,
          toolRefs: [{ ...contract, schemaDigest: computeToolSchemaDigest(contract) }],
        },
        agentId: "matched",
      },
      context as never
    )
    await service.handle("tool/register", { handlerId: "handler-1", ...contract }, context as never)
    await service.handle(
      "session/create",
      { agent: { agentId: "matched" }, commandId: "create-1" },
      context as never
    )
    await expect(
      service.handle(
        "turn/run",
        { sessionId: "session-1", input: "go", commandId: "run-1" },
        context as never
      )
    ).resolves.toMatchObject({ status: "completed" })
    expect(runTurn).toHaveBeenCalledTimes(1)
    await service.close()
  })

  it("drops a closed session's executor subscription while the connection lives on", async () => {
    const subscriptions = new Set<number>()
    let sequence = 0
    const service = createAgentRuntimeService({
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: home, model: "test" },
      home,
      runTurn: jest.fn(async (params: UnifiedTurnParams) => {
        await params.subscribePluginTools?.()
        throw new Error("turn failed")
      }) as never,
      mintSessionId: () => `session-${++sequence}`,
      subscribeExecutorEvents: async () => {
        const id = Math.random()
        subscriptions.add(id)
        return () => void subscriptions.delete(id)
      },
      subscribePluginTools: async () => () => undefined,
      createLease: () => ({ close: async () => undefined, current: null, openKey: null }) as never,
    })
    for (let i = 0; i < 5; i++) {
      const { sessionId } = (await service.handle("session/create", {}, context as never)) as {
        sessionId: string
      }
      await expect(
        service.handle("turn/run", { sessionId, input: "go" }, context as never)
      ).rejects.toThrow("turn failed")
      expect(subscriptions.size).toBe(1)
      await service.handle("session/close", { sessionId }, context as never)
      expect(subscriptions.size).toBe(0)
    }
    await service.close()
  })

  it("replays a creation after a restart without reading other sessions", async () => {
    let sequence = 0
    const mint = () => `session-${++sequence}`
    const first = makeService(emittingTurn(0), mint)
    for (let i = 0; i < 20; i++)
      await first.handle("session/create", { commandId: `create-${i}` }, context as never)
    await first.close()

    const second = makeService(emittingTurn(0), mint)
    const reads = jest.spyOn(fs, "readFileSync")
    try {
      const sessionFiles = () =>
        reads.mock.calls.map(([file]) => String(file)).filter((file) => /session-\d+/.test(file))
      await expect(
        second.handle("session/create", { commandId: "create-7" }, context as never)
      ).resolves.toMatchObject({ sessionId: "session-8", commandId: "create-7" })
      expect(new Set(sessionFiles().map((file) => path.basename(path.dirname(file))))).toEqual(
        new Set(["session-8"])
      )
      reads.mockClear()
      await expect(
        second.handle("session/create", { commandId: "new" }, context as never)
      ).resolves.toMatchObject({ sessionId: "session-21" })
      expect(sessionFiles().every((file) => file.includes("session-21"))).toBe(true)
    } finally {
      reads.mockRestore()
    }
    await second.close()
  })

  it("leaves an unbound session's turns unaffected by the preflight", async () => {
    const runTurn = emittingTurn(0)
    const service = makeService(runTurn, () => "session-1")
    await service.handle("session/create", { commandId: "create-1" }, context as never)
    await expect(
      service.handle(
        "turn/run",
        { sessionId: "session-1", input: "go", commandId: "run-1" },
        context as never
      )
    ).resolves.toMatchObject({ status: "completed" })
    await service.close()
  })
  // ---- ADR-0142 Phase 4: content-addressed assets ---------------------------

  it("stores, stats and deletes assets over RPC", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    const data = Buffer.from("hello asset").toString("base64")

    const put = (await service.handle(
      "asset/put",
      { data, mediaType: "text/plain", name: "note.txt", commandId: "put-1" },
      context as never
    )) as { assetId: string; digest: string; byteLength: number }
    expect(put).toMatchObject({ mediaType: "text/plain", byteLength: 11 })
    expect(put.digest).toMatch(/^sha256-[0-9a-f]{64}$/)

    expect(
      await service.handle("asset/stat", { assetId: put.assetId }, context as never)
    ).toMatchObject({ assetId: put.assetId, digest: put.digest })

    expect(
      await service.handle("asset/delete", { assetId: put.assetId }, context as never)
    ).toEqual({ ok: true })
    await expect(
      service.handle("asset/stat", { assetId: put.assetId }, context as never)
    ).rejects.toMatchObject({ structuredError: { code: "asset_not_found" } })
    await service.close()
  })

  it("declares asset storage but not asset carriage in a turn", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    expect(service.capabilities).toContain("assets-v1")
    expect(service.capabilities).not.toContain("assets-in-turn-v1")
    await service.close()
  })

  it("refuses a turn carrying asset references rather than dropping them", async () => {
    const runTurn = emittingTurn(0)
    const service = makeService(runTurn, () => "session-1")
    await service.handle("session/create", { commandId: "create-1" }, context as never)
    await expect(
      service.handle(
        "turn/run",
        {
          sessionId: "session-1",
          input: {
            prompt: "look",
            assets: [
              { assetId: "asset-1", digest: "sha256-x", mediaType: "image/png", byteLength: 4 },
            ],
          },
          commandId: "run-1",
        },
        context as never
      )
    ).rejects.toMatchObject({ structuredError: { code: "unsupported_capability" } })
    expect(runTurn).not.toHaveBeenCalled()
    await service.close()
  })
  // ---- ADR-0142 Phase 4: keyless record and replay ---------------------------

  it("declares evals and refuses a fixture it cannot accept", async () => {
    const service = makeService(emittingTurn(0), () => "session-1")
    expect(service.capabilities).toContain("evals-v1")

    const rejected = (await service.handle(
      "eval/replay",
      { fixture: { nonsense: true } },
      context as never
    )) as { ok: boolean; errors?: string[]; summary: string }
    expect(rejected.ok).toBe(false)
    expect(rejected.summary).toContain("fixture rejected")
    expect(rejected.errors?.length).toBeGreaterThan(0)
    await service.close()
  })

  it("opens and closes a recording proxy, returning a non-committable fixture", async () => {
    const fixture = recordingProxyFixture()
    const service = makeService(emittingTurn(0), () => "session-1")
    const scenario = { scenarioId: "s1", actors: [{ role: "root", actorRef: "actor-root" }] }

    const started = (await service.handle(
      "eval/record/start",
      { scenario, port: 0, commandId: "record-1" },
      context as never
    )) as { recordingId: string; proxyUrl: string }
    expect(started.proxyUrl).toMatch(/^http:\/\//)
    expect(started.proxyUrl).toBe(fixture.proxy.baseUrl)
    expect(mockCreateRecordingProxy).toHaveBeenCalledWith({ defaultActorRef: "actor-root" })
    expect(fixture.proxy.start).toHaveBeenCalledWith(0)

    const stopped = (await service.handle(
      "eval/record/stop",
      { recordingId: started.recordingId, commandId: "record-stop-1" },
      context as never
    )) as { fixture: { tapes: unknown[]; scenario: unknown }; actors: string[] }
    expect(stopped.fixture.scenario).toEqual(scenario)
    expect(Array.isArray(stopped.fixture.tapes)).toBe(true)
    expect(stopped.fixture).toEqual({
      scenario,
      tapes: fixture.snapshot.tapes,
      assets: fixture.snapshot.assets,
    })
    expect(stopped.actors).toEqual(fixture.snapshot.actors)
    expect(fixture.lifecycle).toEqual(["start", "stop", "snapshot"])

    await expect(
      service.handle("eval/record/stop", { recordingId: started.recordingId }, context as never)
    ).rejects.toMatchObject({ structuredError: { code: "usage_error" } })
    await service.close()
  })

  it("closes an abandoned recording proxy when the service shuts down", async () => {
    const fixture = recordingProxyFixture()
    const service = makeService(emittingTurn(0), () => "session-1")
    const started = (await service.handle(
      "eval/record/start",
      { scenario: { scenarioId: "s1", actors: [] }, port: 0 },
      context as never
    )) as { proxyUrl: string }
    expect(started.proxyUrl).toBe(fixture.proxy.baseUrl)
    expect(fixture.proxy.stop).not.toHaveBeenCalled()
    // This service owns proxy lifetime; socket forwarding is tested beside
    // recording-proxy, without binding a socket in the service unit fixture.
    await service.close()
    expect(fixture.proxy.stop).toHaveBeenCalledTimes(1)
    expect(fixture.lifecycle).toEqual(["start", "stop", "snapshot"])
  })
})
