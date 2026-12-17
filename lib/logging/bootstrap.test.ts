/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"
import { IDBFactory } from "fake-indexeddb"
import { spanToLogEntry } from "@cognia/agent-trace/span-to-log-entry"

import type { LangfuseTransport } from "./transports/langfuse-transport"
import type { RemoteTransport } from "./transports"

const mockIsTauri = jest.fn(() => false)
const mockPostTauriTelemetryJson = jest.fn<Promise<{ ok: boolean }>, unknown[]>(async () => ({
  ok: true,
}))
const mockConfigureTauriSidecarTelemetry = jest.fn<Promise<void>, unknown[]>(async () => undefined)
const mockIngestLangfuseTraceBatch = jest.fn(
  async (
    ..._args: Parameters<typeof import("@/lib/logging/langfuse-host").ingestLangfuseTraceBatch>
  ) => ({
    acceptedSpans: 1,
    duplicateSpans: 0,
    status: 202,
  })
)
const mockSetLangfuseCredentials = jest.fn(async () => undefined)
const mockCreateTauriOtlpFetch = jest.fn(
  (options: { credential: unknown }) =>
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      await mockPostTauriTelemetryJson(String(input), String(init?.body ?? ""), options.credential)
      return { ok: true, status: 200, headers: { get: () => null } } as unknown as Response
    }
)

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: () => mockIsTauri(),
  // `hasHostRuntime()` resolves the host PROFILE, which reads the platform, so
  // this mock has to answer consistently with the flags above. A partial mock
  // left `detectPlatform` undefined and the profile resolver threw.
  detectPlatform: () => (mockIsTauri() ? "tauri" : "web"),
}))
jest.mock("./transports/tauri-fetch-shim", () => ({
  configureTauriSidecarTelemetry: (...args: unknown[]) =>
    mockConfigureTauriSidecarTelemetry(...args),
  createTauriOtlpFetch: (...args: unknown[]) => mockCreateTauriOtlpFetch(...(args as [never])),
  postTauriTelemetryJson: (...args: Parameters<typeof mockPostTauriTelemetryJson>) =>
    mockPostTauriTelemetryJson(...args),
}))
jest.mock("@/lib/logging/langfuse-host", () => ({
  ingestLangfuseTraceBatch: (...args: Parameters<typeof mockIngestLangfuseTraceBatch>) =>
    mockIngestLangfuseTraceBatch(...args),
  setLangfuseCredentials: (...args: Parameters<typeof mockSetLangfuseCredentials>) =>
    mockSetLangfuseCredentials(...args),
}))

// `bootstrap.ts` ships an IIFE-style `hasBootstrapped` flag at module scope.
// Each test resets the module registry and the localStorage / IDB factory so
// the suite stays isolated.
beforeEach(() => {
  jest.resetModules()
  jest.clearAllMocks()
  mockIsTauri.mockReturnValue(false)
  localStorage.clear()
  const factory = new IDBFactory()
  ;(globalThis as { indexedDB: IDBFactory }).indexedDB = factory
  ;(window as unknown as { indexedDB: IDBFactory }).indexedDB = factory
})

// `setPlatformLoggingConfig` is a Tauri IPC call we must keep silent in
// jsdom. The native-logging module already handles `!isTauri()` by no-op'ing,
// but we still mock it to avoid pulling in the Tauri API surface.
jest.mock("@/lib/native/native-logging", () => ({
  setPlatformLoggingConfig: jest.fn(async () => null),
}))

describe("bootstrapLogger persistence + transport attach/detach", () => {
  it("persists pending and terminal rows locally without exporting a pending duplicate", async () => {
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        console: false,
        indexedDB: false,
        native: false,
        remote: false,
        agentTrace: true,
        agentTraceOtlp: true,
        agentTraceOtlpConfig: {
          preset: "custom",
          endpoint: "http://127.0.0.1:4318/v1/traces",
          headers: {},
          serviceName: "test",
        },
      })
    )
    const { bootstrapLogger } = await import("./bootstrap")
    bootstrapLogger()
    const { getTransport } = await import("@cognia/logging")
    const { startSpan, endSpan } = await import("@cognia/agent-trace/emitter")
    const { queryByTrace } = await import("@/lib/db/agent-traces")
    const handle = startSpan({
      operationName: "invoke_agent",
      surface: "chat",
      providerName: "openai",
      sessionId: "pending-test",
    })
    const local = getTransport("agent-trace") as { flush(): Promise<void> }
    const remote = getTransport("agent-trace-otlp") as { getHealth(): { queueDepth: number } }
    await local.flush()
    expect(await queryByTrace(handle.traceId)).toEqual([
      expect.objectContaining({ status: "pending" }),
    ])
    expect(remote.getHealth().queueDepth).toBe(0)
    endSpan(handle.spanId)
    await local.flush()
    expect(await queryByTrace(handle.traceId)).toEqual([expect.objectContaining({ status: "ok" })])
    expect(remote.getHealth().queueDepth).toBe(1)
  })
  // Audit A12: online evaluation reads the trace back out of `agentTraces`, so
  // it is offered a trace on the store's commit receipt — never for a span
  // that was only emitted, and not at all with the store off.
  it("offers online evaluation a trace only once its root committed to the store", async () => {
    const settings = (agentTrace: boolean) =>
      JSON.stringify({
        console: false,
        indexedDB: false,
        native: false,
        remote: false,
        agentTrace,
        agentTraceOtlp: true,
        agentTraceOtlpConfig: {
          preset: "custom",
          endpoint: "http://127.0.0.1:4318/v1/traces",
          headers: {},
          serviceName: "test",
        },
      })
    localStorage.setItem("cognia-logging-transports", settings(true))
    const { bootstrapLogger, applyLoggingSettings } = await import("./bootstrap")
    bootstrapLogger()
    const { getTransport } = await import("@cognia/logging")
    const { __setOnlineEvalPolicyCacheForTests } = await import("@/lib/ai/eval/online/policy-cache")
    const { getDb } = await import("@/lib/db/schema")
    const { startSpan, endSpan } = await import("@cognia/agent-trace/emitter")
    __setOnlineEvalPolicyCacheForTests([
      {
        schema: "cognia-online-eval-policy/v1",
        id: "p1",
        versionId: "p1@1",
        name: "n",
        enabled: true,
        shadow: false,
        selector: {},
        deterministicEvaluatorVersionIds: [],
        judgeEvaluatorVersionIds: [],
        sampling: { judgeRate: 0, judgeDailyMax: 1 },
        budget: { dailyUsdCap: 1 },
        escalation: {
          thresholdBand: 0.1,
          onEvaluatorConflict: false,
          onJudgeParseFailure: false,
          onNegativeFeedback: false,
        },
        createdAt: 0,
        updatedAt: 0,
      },
    ])
    const local = getTransport("agent-trace") as { flush(): Promise<void> }
    const queued = async () => (await getDb().evalOnlineQueue.toArray()).map((row) => row.traceId)
    const settle = async () => {
      for (let i = 0; i < 5; i += 1) await Promise.resolve()
      await local.flush()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    const persisted = startSpan({
      operationName: "invoke_agent",
      surface: "chat",
      providerName: "openai",
      sessionId: "eval-test",
    })
    await settle()
    // The pending root is in the store, but a running turn is not work.
    expect(await queued()).toEqual([])
    endSpan(persisted.spanId)
    await settle()
    expect(await queued()).toEqual([persisted.traceId])

    applyLoggingSettings({ transports: JSON.parse(settings(false)), persist: false })
    const unpersisted = startSpan({
      operationName: "invoke_agent",
      surface: "chat",
      providerName: "openai",
      sessionId: "eval-test",
    })
    endSpan(unpersisted.spanId)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await queued()).toEqual([persisted.traceId])
    __setOnlineEvalPolicyCacheForTests([])
  })
  it("exports renderer-owned workflow, MCP and plugin spans even when a Host exists", async () => {
    mockIsTauri.mockReturnValue(true)
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        console: false,
        indexedDB: false,
        native: false,
        remote: false,
        agentTrace: false,
        agentTraceOtlp: true,
        agentTraceOtlpConfig: {
          preset: "custom",
          endpoint: "http://127.0.0.1:4318/v1/traces",
          headers: {},
          serviceName: "test",
        },
      })
    )
    const { bootstrapLogger } = await import("./bootstrap")
    bootstrapLogger()
    const { getTransport } = await import("@cognia/logging")
    const { emitFinishedSpan } = await import("@cognia/agent-trace/emitter")
    for (const [operationName, surface] of [
      ["chat", "workflow"],
      ["execute_tool", "mcp"],
      ["execute_tool", "plugin"],
    ] as const) {
      emitFinishedSpan({ operationName, surface, providerName: "cognia.plugin", sessionId: "s" })
    }
    const transport = getTransport("agent-trace-otlp") as {
      flush(): Promise<void>
      getHealth(): { queueDepth: number }
    }
    expect(transport.getHealth().queueDepth).toBe(3)
    await transport.flush()
    expect(mockPostTauriTelemetryJson).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining("execute_tool"),
      expect.anything()
    )
  })
  it("exports ordinary logs independently from Agent Trace through the Rust Host", async () => {
    mockIsTauri.mockReturnValue(true)
    localStorage.setItem("cognia-logging-config", JSON.stringify({ enableConsole: false }))
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        console: false,
        indexedDB: false,
        native: false,
        remote: false,
        langfuse: false,
        agentTrace: false,
        agentTraceOtlp: false,
        otlpLogs: true,
        agentTraceOtlpConfig: {
          preset: "grafana-cloud",
          endpoint: "https://otlp-gateway-prod-us-central-0.grafana.net/otlp/v1/traces",
          headers: {},
          serviceName: "cognia-renderer",
          environment: "production",
          grafanaCloud: { instanceId: "instance-01", apiTokenConfigured: true },
        },
      })
    )

    const mod = await import("./bootstrap")
    mod.bootstrapLogger()
    const { createLogger, getTransport } = await import("@cognia/logging")
    expect(getTransport("console")).toBeUndefined()
    expect(getTransport("agent-trace-otlp")).toBeUndefined()
    createLogger("network:sync").error("Sync failed", new Error("offline"))
    const logTransport = getTransport("otlp-logs") as {
      flush: () => Promise<void>
      getHealth: () => { status: string; lastError?: string }
    }
    await logTransport.flush()

    expect(logTransport.getHealth()).toMatchObject({ status: "healthy" })

    expect(mockCreateTauriOtlpFetch).toHaveBeenCalledWith({
      credential: { kind: "grafanaCloud", instanceId: "instance-01" },
    })
    expect(mockPostTauriTelemetryJson).toHaveBeenCalledWith(
      "https://otlp-gateway-prod-us-central-0.grafana.net/otlp/v1/logs",
      expect.stringContaining('"severityText":"ERROR"'),
      { kind: "grafanaCloud", instanceId: "instance-01" }
    )
  })

  it("hands the Host a separate native metrics endpoint, never one derived from the trace URL", async () => {
    mockIsTauri.mockReturnValue(true)
    const settings = (metricsEndpoint: string, agentTraceOtlp = true) => ({
      console: false,
      indexedDB: false,
      native: false,
      remote: false,
      langfuse: false,
      agentTrace: false,
      agentTraceOtlp,
      agentTraceOtlpConfig: {
        preset: "custom",
        endpoint: "http://127.0.0.1:4318/v1/traces",
        metricsEndpoint,
        headers: {},
        serviceName: "test",
      },
    })
    const mod = await import("./bootstrap")
    const lastCall = () =>
      mockConfigureTauriSidecarTelemetry.mock.calls.at(-1)?.[0] as {
        enabled: boolean
        endpoint: string
        metricsEndpoint: string
      }

    localStorage.setItem("cognia-logging-transports", JSON.stringify(settings("")))
    const state = mod.bootstrapLogger()
    expect(lastCall()).toMatchObject({
      enabled: true,
      endpoint: "http://127.0.0.1:4318/v1/traces",
      metricsEndpoint: "",
    })

    mod.applyLoggingSettings({
      transports: {
        ...state.transports,
        agentTraceOtlpConfig: {
          ...state.transports.agentTraceOtlpConfig,
          metricsEndpoint: " http://127.0.0.1:4318/v1/metrics ",
        },
      },
      persist: false,
    })
    expect(lastCall().metricsEndpoint).toBe("http://127.0.0.1:4318/v1/metrics")

    // A credential-bearing URL fails the same egress policy as the trace URL.
    mod.applyLoggingSettings({
      transports: {
        ...state.transports,
        agentTraceOtlpConfig: {
          ...state.transports.agentTraceOtlpConfig,
          metricsEndpoint: "http://user:secret@127.0.0.1:4318/v1/metrics",
        },
      },
      persist: false,
    })
    expect(lastCall().metricsEndpoint).toBe("")

    // Trace export off: no metrics endpoint either.
    mod.applyLoggingSettings({
      transports: {
        ...state.transports,
        agentTraceOtlp: false,
        agentTraceOtlpConfig: {
          ...state.transports.agentTraceOtlpConfig,
          metricsEndpoint: "http://127.0.0.1:4318/v1/metrics",
        },
      },
      persist: false,
    })
    expect(lastCall()).toMatchObject({ enabled: false, metricsEndpoint: "" })
  })

  describe("generic OTLP consent and destination (F09)", () => {
    const otlpSettings = (endpoint: string) => ({
      console: false,
      indexedDB: false,
      native: false,
      remote: false,
      langfuse: false,
      agentTrace: false,
      agentTraceOtlp: true,
      agentTraceOtlpConfig: {
        preset: "custom",
        endpoint,
        headers: {},
        serviceName: "test",
      },
    })

    async function queueSpans(count: number) {
      const { emitFinishedSpan } = await import("@cognia/agent-trace/emitter")
      for (let index = 0; index < count; index += 1) {
        emitFinishedSpan({
          operationName: "execute_tool",
          surface: "plugin",
          providerName: "cognia.plugin",
          sessionId: `queued-${index}`,
        })
      }
    }

    it("sends nothing after the trace toggle is switched off", async () => {
      const fetchSpy = jest
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("", { status: 200 }))
      try {
        localStorage.setItem(
          "cognia-logging-transports",
          JSON.stringify(otlpSettings("http://127.0.0.1:4318/v1/traces"))
        )
        const mod = await import("./bootstrap")
        const state = mod.bootstrapLogger()
        const { getTransport } = await import("@cognia/logging")
        await queueSpans(3)
        const transport = getTransport("agent-trace-otlp") as {
          getHealth(): { queueDepth: number; droppedByReason?: Record<string, number> }
        }
        expect(transport.getHealth().queueDepth).toBe(3)

        mod.applyLoggingSettings({
          transports: { ...state.transports, agentTraceOtlp: false },
          persist: false,
        })
        await new Promise((resolve) => setTimeout(resolve, 0))

        expect(getTransport("agent-trace-otlp")).toBeUndefined()
        expect(transport.getHealth()).toMatchObject({
          queueDepth: 0,
          droppedByReason: { "shutdown-discarded": 3 },
        })
        expect(fetchSpy).not.toHaveBeenCalled()
      } finally {
        fetchSpy.mockRestore()
      }
    })

    it("delivers none of the old queue to a newly configured endpoint", async () => {
      const fetchSpy = jest
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("", { status: 200 }))
      try {
        localStorage.setItem(
          "cognia-logging-transports",
          JSON.stringify(otlpSettings("http://127.0.0.1:4318/v1/traces"))
        )
        const mod = await import("./bootstrap")
        const state = mod.bootstrapLogger()
        const { getTransport } = await import("@cognia/logging")
        await queueSpans(2)

        mod.applyLoggingSettings({
          transports: {
            ...state.transports,
            agentTraceOtlpConfig: {
              ...state.transports.agentTraceOtlpConfig,
              endpoint: "http://127.0.0.1:5318/v1/traces",
            },
          },
          persist: false,
        })
        const transport = getTransport("agent-trace-otlp") as {
          flush(): Promise<void>
          getHealth(): { droppedByReason?: Record<string, number> }
        }
        await transport.flush()

        expect(fetchSpy).not.toHaveBeenCalled()
        expect(transport.getHealth().droppedByReason).toEqual({ "destination-changed": 2 })
      } finally {
        fetchSpy.mockRestore()
      }
    })
  })

  it("blocks credentialed OTLP export from a non-Tauri WebView", async () => {
    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("", { status: 200 }))
    localStorage.setItem("cognia-logging-config", JSON.stringify({ enableConsole: false }))
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        console: false,
        indexedDB: false,
        native: false,
        remote: false,
        langfuse: false,
        agentTrace: false,
        agentTraceOtlp: false,
        otlpLogs: true,
        agentTraceOtlpConfig: {
          preset: "grafana-cloud",
          endpoint: "https://otlp-gateway-prod-us-central-0.grafana.net/otlp/v1/traces",
          headers: {},
          serviceName: "cognia-renderer",
          environment: "production",
          grafanaCloud: { instanceId: "instance-01", apiTokenConfigured: true },
        },
      })
    )

    try {
      const mod = await import("./bootstrap")
      mod.bootstrapLogger()
      const { createLogger, getTransport } = await import("@cognia/logging/core")
      const transport = getTransport("otlp-logs") as {
        flush: () => Promise<void>
        getHealth: () => { status: string }
      }
      createLogger("network:sync").warn("retry")
      await transport.flush()

      expect(fetchSpy).not.toHaveBeenCalled()
      expect(transport.getHealth().status).toBe("degraded")
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("drops every renderer-owned OTLP header from programmatic settings updates", async () => {
    const mod = await import("./bootstrap")
    const initial = mod.bootstrapLogger()

    const result = mod.applyLoggingSettings({
      transports: {
        agentTraceOtlpConfig: {
          ...initial.transports.agentTraceOtlpConfig,
          headers: {
            "X-Environment": "staging",
            Authorization: "Bearer renderer-secret",
            "X-Api-Key": "renderer-secret",
          },
        },
      },
      persist: false,
    })

    expect(result.transports.agentTraceOtlpConfig.headers).toEqual({})
  })

  it("never carries persisted renderer-owned OTLP headers into the resolved settings", async () => {
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        agentTraceOtlpConfig: {
          preset: "self-hosted",
          endpoint: "https://collector.example/v1/traces",
          headers: {
            "X-Honeycomb-Team": "renderer-secret",
            "X-Environment": "staging",
          },
        },
      })
    )

    const mod = await import("./bootstrap")
    const state = mod.bootstrapLogger()

    expect(state.transports.agentTraceOtlpConfig.headers).toEqual({})
    expect(JSON.stringify(state.transports)).not.toContain("renderer-secret")
  })

  it("blocks credential-bearing generic Remote URLs in a WebView", async () => {
    localStorage.setItem(
      "cognia-logging-config",
      JSON.stringify({
        enableConsole: false,
        enableRemote: true,
        remoteEndpoint: "https://logs.example/ingest?api_key=renderer-secret",
      })
    )
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        console: false,
        remote: true,
        remoteConfig: {
          endpoint: "https://logs.example/ingest?api_key=renderer-secret",
        },
      })
    )

    const mod = await import("./bootstrap")
    mod.bootstrapLogger()
    const { getTransport } = await import("@cognia/logging/core")

    expect(getTransport("remote")).toBeUndefined()
  })

  // Remote logging used to be removed with `close()`, which flushes: turning
  // it off still sent what it had buffered, and a repointed endpoint received
  // what was collected for the old one.
  describe("remote logging withdrawal and repointing", () => {
    function remoteSettings(endpoint: string, batchSize = 50) {
      return {
        endpoint,
        batchSize,
        flushInterval: 60_000,
        maxRetries: 0,
        retryDelay: 0,
      }
    }

    async function bootRemote(endpoint: string) {
      localStorage.setItem(
        "cognia-logging-config",
        JSON.stringify({ enableConsole: false, enableRemote: true, remoteEndpoint: endpoint })
      )
      localStorage.setItem(
        "cognia-logging-transports",
        JSON.stringify({
          console: false,
          indexedDB: false,
          remote: true,
          remoteConfig: remoteSettings(endpoint),
        })
      )
      const mod = await import("./bootstrap")
      mod.bootstrapLogger()
      const core = await import("@cognia/logging/core")
      return { mod, core }
    }

    it("sends nothing it buffered once remote logging is switched off", async () => {
      const fetchSpy = jest
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("", { status: 200 }))
      try {
        const { mod, core } = await bootRemote("https://logs.example/ingest")
        const remote = core.getTransport<RemoteTransport>("remote")
        core.createLogger("withdraw-test").warn("queued before the switch")
        mod.applyLoggingSettings({ transports: { remote: false } })
        await new Promise((resolve) => setTimeout(resolve, 20))

        expect(core.getTransport("remote")).toBeUndefined()
        expect(fetchSpy).not.toHaveBeenCalled()
        expect(remote?.getHealth()).toMatchObject({
          droppedByReason: expect.objectContaining({ "shutdown-discarded": 1 }),
        })
      } finally {
        fetchSpy.mockRestore()
      }
    })

    it("never delivers to a repointed endpoint, nor to the old one, what the old one collected", async () => {
      const fetchSpy = jest
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("", { status: 200 }))
      try {
        const { mod, core } = await bootRemote("https://old-logs.example/ingest")
        const before = core.getTransport<RemoteTransport>("remote")
        core.createLogger("repoint-test").warn("collected for the old endpoint")
        mod.applyLoggingSettings({
          config: { remoteEndpoint: "https://new-logs.example/ingest" },
          transports: { remoteConfig: remoteSettings("https://new-logs.example/ingest") },
        })
        const after = core.getTransport<RemoteTransport>("remote")
        expect(after).toBeDefined()
        expect(after).not.toBe(before)
        await after?.flush()
        await new Promise((resolve) => setTimeout(resolve, 20))

        expect(fetchSpy).not.toHaveBeenCalled()
        expect(before?.getHealth()).toMatchObject({
          droppedByReason: expect.objectContaining({ "destination-changed": 1 }),
        })
      } finally {
        fetchSpy.mockRestore()
      }
    })

    it("still flushes to its own endpoint when only a batching option changes", async () => {
      const fetchSpy = jest
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("", { status: 200 }))
      try {
        const endpoint = "https://logs.example/ingest"
        const { mod, core } = await bootRemote(endpoint)
        core.createLogger("rebatch-test").warn("collected under the same endpoint")
        mod.applyLoggingSettings({ transports: { remoteConfig: remoteSettings(endpoint, 10) } })
        await new Promise((resolve) => setTimeout(resolve, 20))

        expect(fetchSpy).toHaveBeenCalledTimes(1)
        expect(String(fetchSpy.mock.calls[0][0])).toBe(endpoint)
      } finally {
        fetchSpy.mockRestore()
      }
    })
  })

  it("applies the final-body PII gate to the generic Remote transport", async () => {
    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("", { status: 200 }))
    localStorage.setItem(
      "cognia-logging-config",
      JSON.stringify({
        enableConsole: false,
        enableRemote: true,
        remoteEndpoint: "https://logs.example/ingest",
      })
    )
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        console: false,
        indexedDB: false,
        remote: true,
        remoteConfig: {
          endpoint: "https://logs.example/ingest",
          batchSize: 50,
          flushInterval: 5000,
          maxRetries: 0,
          retryDelay: 0,
        },
      })
    )

    try {
      const mod = await import("./bootstrap")
      mod.bootstrapLogger()
      const { createLogger, getTransport } = await import("@cognia/logging/core")
      createLogger("privacy-test").warn("email alice@example.com")
      await (getTransport("remote") as { flush: () => Promise<void> }).flush()

      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  // Audit A01: the span fan-out walked every transport, so the full span —
  // previews and event text included — landed in `cognia-logs` and at a
  // configured remote log endpoint with content capture and Agent OTLP off.
  // F05: each model call of a sidecar AI SDK turn is repatriated for the local
  // waterfall, but the sidecar's own pipeline already exports it remotely.
  it("keeps a local-only mirror span out of every remote exporter", async () => {
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        console: false,
        indexedDB: false,
        native: false,
        remote: false,
        agentTrace: true,
        agentTraceOtlp: true,
        agentTraceOtlpConfig: {
          preset: "custom",
          endpoint: "http://127.0.0.1:4318/v1/traces",
          headers: {},
          serviceName: "test",
        },
      })
    )
    const { bootstrapLogger } = await import("./bootstrap")
    bootstrapLogger()
    const core = await import("@cognia/logging/core")
    const { emitFinishedSpan } = await import("@cognia/agent-trace/emitter")
    const local = core.getTransport("agent-trace") as unknown as { log: (entry: unknown) => void }
    const remote = core.getTransport("agent-trace-otlp") as unknown as {
      log: (entry: unknown) => void
    }
    const localLog = jest.spyOn(local, "log")
    const remoteLog = jest.spyOn(remote, "log")
    const base = {
      operationName: "chat" as const,
      providerName: "openai",
      surface: "chat" as const,
      sessionId: "f05",
    }

    emitFinishedSpan({ ...base, metadata: { localOnly: true } })
    expect(localLog).toHaveBeenCalledTimes(1)
    expect(remoteLog).not.toHaveBeenCalled()

    emitFinishedSpan(base)
    expect(localLog).toHaveBeenCalledTimes(2)
    expect(remoteLog).toHaveBeenCalledTimes(1)
  })

  it("never hands an Agent Trace span to an ordinary log sink", async () => {
    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("", { status: 200 }))
    localStorage.setItem(
      "cognia-logging-config",
      JSON.stringify({
        enableConsole: true,
        enableRemote: true,
        remoteEndpoint: "https://logs.example/ingest",
      })
    )
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        console: true,
        indexedDB: true,
        remote: true,
        agentTrace: true,
        agentTraceOtlp: false,
        remoteConfig: {
          endpoint: "https://logs.example/ingest",
          batchSize: 50,
          flushInterval: 5000,
          maxRetries: 0,
          retryDelay: 0,
        },
      })
    )

    try {
      const mod = await import("./bootstrap")
      mod.bootstrapLogger()
      const core = await import("@cognia/logging/core")
      const { emitFinishedSpan } = await import("@cognia/agent-trace/emitter")
      const spy = { name: "spy-ordinary-sink", log: jest.fn() }
      core.addTransport(spy)
      const ordinary = ["console", "indexeddb", "remote", "observability-spool"]
        .map((name) => core.getTransport(name))
        .filter((t): t is NonNullable<typeof t> => Boolean(t))
      const spies = ordinary.map((t) => jest.spyOn(t, "log"))
      const local = core.getTransport("agent-trace") as unknown as {
        log: (entry: unknown) => void
        flush: () => Promise<void>
      }
      const localLog = jest.spyOn(local, "log")

      emitFinishedSpan({
        operationName: "invoke_agent",
        providerName: "cognia.team",
        surface: "agent-team",
        sessionId: "a01",
        outputPreview: "SENTINEL reply",
        events: [{ name: "message_delta", at: 1, attributes: { text: "SENTINEL" } }],
      })
      await local.flush()
      await (core.getTransport("remote") as { flush: () => Promise<void> }).flush()

      expect(ordinary.map((t) => t.name)).toEqual(
        expect.arrayContaining(["console", "indexeddb", "remote"])
      )
      expect(localLog).toHaveBeenCalledTimes(1)
      expect(spy.log).not.toHaveBeenCalled()
      for (const s of spies) expect(s).not.toHaveBeenCalled()
      const bodies = fetchSpy.mock.calls.map((call) => String(call[1]?.body ?? ""))
      expect(bodies.join("\n")).not.toContain("SENTINEL")
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("derives the OTLP Logs endpoint from trace and collector base URLs", async () => {
    const { otlpLogsEndpoint, postHogAiEndpoint, resolvePostHogDestinations } =
      await import("./bootstrap")
    expect(otlpLogsEndpoint("http://localhost:4318/v1/traces")).toBe(
      "http://localhost:4318/v1/logs"
    )
    expect(otlpLogsEndpoint("https://collector.example/otlp/")).toBe(
      "https://collector.example/otlp/v1/logs"
    )
    expect(otlpLogsEndpoint(" ")).toBe("")
    expect(postHogAiEndpoint("https://eu.i.posthog.com/custom")).toBe(
      "https://eu.i.posthog.com/i/v0/ai/otel"
    )
    expect(
      resolvePostHogDestinations({
        managed: { productAnalytics: false, aiObservability: false },
        byo: {
          productAnalytics: true,
          aiObservability: true,
          host: "https://posthog.example/private/path",
          projectToken: "phc_project",
        },
      })
    ).toEqual([
      {
        id: "byo",
        host: "https://posthog.example",
        projectToken: "phc_project",
        productAnalytics: true,
        aiObservability: true,
      },
    ])
  })

  // Audit A07: a BYO project equal to the managed one registered two
  // transports for one project, so every span arrived twice.
  it("folds a BYO PostHog project that is the managed one into a single destination", async () => {
    const previousHost = process.env.NEXT_PUBLIC_POSTHOG_HOST
    const previousToken = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN
    process.env.NEXT_PUBLIC_POSTHOG_HOST = "https://us.i.posthog.com"
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = "phc_managed"
    try {
      const { resolvePostHogDestinations } = await import("./bootstrap")
      expect(
        resolvePostHogDestinations({
          managed: { productAnalytics: true, aiObservability: false },
          byo: {
            productAnalytics: false,
            aiObservability: true,
            host: "https://us.i.posthog.com/",
            projectToken: "phc_managed",
          },
        })
      ).toEqual([
        {
          id: "managed",
          host: "https://us.i.posthog.com",
          projectToken: "phc_managed",
          productAnalytics: true,
          aiObservability: true,
        },
      ])
    } finally {
      if (previousHost === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_HOST
      else process.env.NEXT_PUBLIC_POSTHOG_HOST = previousHost
      if (previousToken === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN
      else process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = previousToken
    }
  })

  it("sends PostHog product analytics through the native leg on desktop", async () => {
    mockIsTauri.mockReturnValue(true)
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        posthogConfig: {
          managed: { productAnalytics: false, aiObservability: false },
          byo: {
            productAnalytics: true,
            aiObservability: false,
            host: "https://posthog.example",
            projectToken: "phc_project",
          },
        },
      })
    )
    localStorage.setItem(
      "cognia-behavior-telemetry-enabled",
      JSON.stringify({ enabled: true, destinations: { local: false, remote: false } })
    )
    const mod = await import("./bootstrap")
    mod.bootstrapLogger()

    const { trackEvent } = await import("@/lib/telemetry/events/track-event")
    await trackEvent("telemetry.posthog.test", { source: "settings" })

    expect(mockPostTauriTelemetryJson).toHaveBeenCalledTimes(1)
    const [endpoint, body, credential, signal] = mockPostTauriTelemetryJson.mock.calls[0]
    // The renderer CSP blocks a direct connection, so this must not be a
    // browser fetch — it has to cross into Rust.
    expect(endpoint).toBe("https://posthog.example/batch/")
    expect(credential).toEqual({ kind: "none" })
    expect(signal).toEqual(expect.any(AbortSignal))
    const payload = JSON.parse(body as string)
    expect(payload.api_key).toBe("phc_project")
    expect(payload.batch[0].event).toBe("telemetry.posthog.test")
    expect(payload.batch[0].distinct_id).toBe(
      localStorage.getItem("cognia-posthog-product-distinct-id")
    )
    expect(payload.batch[0].distinct_id).not.toBe(
      localStorage.getItem("cognia-observability-installation-id")
    )
  })

  it("forwards a behavior-event cancellation signal to the OTLP egress", async () => {
    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("", { status: 200 }))
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        console: false,
        indexedDB: false,
        native: false,
        remote: false,
        langfuse: false,
        agentTrace: false,
        agentTraceOtlp: false,
        otlpLogs: false,
        agentTraceOtlpConfig: { preset: "custom", endpoint: "https://collector.example/v1/traces" },
      })
    )
    localStorage.setItem(
      "cognia-behavior-telemetry-enabled",
      JSON.stringify({
        enabled: true,
        destinations: { local: false, remote: true },
      })
    )
    const mod = await import("./bootstrap")
    mod.bootstrapLogger()
    const { trackEvent } = await import("@/lib/telemetry/events/track-event")
    const controller = new AbortController()
    await trackEvent("app.screen.viewed", { route: "/performance" }, { signal: controller.signal })
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://collector.example/v1/logs",
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        keepalive: true,
        method: "POST",
      })
    )
    const passedSignal = (fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined)?.signal
    expect(passedSignal?.aborted).toBe(false)
    controller.abort()
    // New calls with an aborted caller signal reject before hitting fetch.
    const { trackEventDelivery } = await import("@/lib/telemetry/events/track-event")
    await expect(
      trackEventDelivery(
        "app.screen.viewed",
        { route: "/performance" },
        { signal: controller.signal }
      )
    ).resolves.toEqual({ delivered: [], failed: [], skippedReason: "aborted" })
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // HTTP 200 partialSuccess rejection and HTML 2xx must both count as failed (audit UI06).
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ partialSuccess: { rejectedLogRecords: 1 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    )
    await expect(
      trackEventDelivery("app.screen.viewed", { route: "/performance" })
    ).resolves.toEqual({ delivered: [], failed: ["otlp"] })

    fetchSpy.mockResolvedValueOnce(
      new Response("<html><body>Not OTLP</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })
    )
    await expect(
      trackEventDelivery("app.screen.viewed", { route: "/performance" })
    ).resolves.toEqual({ delivered: [], failed: ["otlp"] })
    fetchSpy.mockRestore()
  })

  it("wires PostHog AI with its separate identity and 4 MB request limit", async () => {
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        posthogConfig: {
          managed: { productAnalytics: false, aiObservability: false },
          byo: {
            productAnalytics: true,
            aiObservability: true,
            host: "https://posthog.example",
            projectToken: "phc_project",
          },
        },
      })
    )
    const mod = await import("./bootstrap")
    mod.bootstrapLogger()
    const { getTransport } = await import("@cognia/logging/core")
    const transport = getTransport("agent-trace-posthog-byo") as unknown as {
      options: {
        destinationFingerprint: string
        maxRequestBytes: number
        resource: { spanAttributes?: Record<string, string> }
      }
    }

    expect(transport.options.maxRequestBytes).toBe(4 * 1024 * 1024)
    expect(transport.options.destinationFingerprint).toContain("https://posthog.example")
    expect(transport.options.resource.spanAttributes?.["posthog.distinct_id"]).toBe(
      localStorage.getItem("cognia-observability-installation-id")
    )
    expect(transport.options.resource.spanAttributes?.["posthog.distinct_id"]).not.toBe(
      localStorage.getItem("cognia-posthog-product-distinct-id")
    )
  })

  it("registers no native leg outside the desktop shell, even with the toggle on", async () => {
    mockIsTauri.mockReturnValue(false)
    const mod = await import("./bootstrap")
    const state = mod.bootstrapLogger()
    // The setting is untouched — it is the user's, and it decides on desktop.
    expect(state.transports.native).toBe(true)
    // But neither Tauri-only transport is registered, so neither can report a
    // permanent `offline` into the health summary.
    expect(mod.listRegisteredTransports()).not.toContain("native")
    expect(mod.listRegisteredTransports()).not.toContain("breadcrumb")
  })

  it("registers the native leg and crash breadcrumbs on the desktop", async () => {
    mockIsTauri.mockReturnValue(true)
    const mod = await import("./bootstrap")
    mod.bootstrapLogger()
    expect(mod.listRegisteredTransports()).toEqual(expect.arrayContaining(["native", "breadcrumb"]))
  })

  it("registers the default transports on first run", async () => {
    const mod = await import("./bootstrap")
    const state = mod.bootstrapLogger()
    expect(state.transports.console).toBe(true)
    expect(state.transports.indexedDB).toBe(true)
    expect(state.transports.native).toBe(true)
    // Remote remains available by default; BYO Langfuse requires explicit
    // project credentials and therefore starts disabled.
    expect(state.transports.remote).toBe(true)
    expect(state.transports.langfuse).toBe(false)
    expect(state.transports.langfuseConfig).toEqual({
      enabled: false,
      baseUrl: "https://cloud.langfuse.com",
      publicKey: "",
      secretKeyConfigured: false,
      environment: "production",
      captureModelContent: false,
      captureToolContent: false,
    })
    expect(state.transports.posthogConfig).toEqual({
      managed: { productAnalytics: false, aiObservability: false },
      byo: {
        productAnalytics: false,
        aiObservability: false,
        host: "",
        projectToken: "",
      },
    })
    const names = mod.listRegisteredTransports()
    expect(names).toEqual(expect.arrayContaining(["console", "indexeddb", "observability-spool"]))
    // The local recovery spool configures bounded TTL pruning so historical
    // warnings cannot permanently saturate the store.
    expect(mod.OBSERVABILITY_SPOOL_MAX_AGE_MS).toBe(7 * 24 * 60 * 60 * 1000)
    const spool = mod.getObservabilitySpoolTransport()?.getSpool()
    expect(spool).toBeDefined()
    const expiredAt = new Date(
      Date.now() - mod.OBSERVABILITY_SPOOL_MAX_AGE_MS - 60_000
    ).toISOString()
    const freshAt = new Date().toISOString()
    const baseEvent = {
      schemaVersion: 1 as const,
      kind: "log" as const,
      severity: "warn" as const,
      name: "test.spool",
      code: "test.spool",
      scope: {
        tenantId: "t",
        installationId: "i",
        runtime: "browser" as const,
        processId: "p",
        module: "test",
        buildId: "b",
        appVersion: "0.1.0",
      },
      correlation: {},
      privacy: {
        redactionVersion: "privacy-v1",
        capturePolicy: "metadata-only" as const,
        contentCaptured: false,
        removedFields: [],
      },
      delivery: { spoolSequence: 0, flushWatermark: 0 },
      payload: { message: "spool-ttl-check" },
    }
    await spool!.enqueue({ ...baseEvent, eventId: "expired-warn", occurredAt: expiredAt })
    const freshResult = await spool!.enqueue({
      ...baseEvent,
      eventId: "fresh-warn",
      occurredAt: freshAt,
    })
    expect(freshResult.status).toBe("stored")
    expect(freshResult.evicted.map((record) => record.event.eventId)).toContain("expired-warn")
    // Remote stays detached without a configured endpoint, even when its
    // toggle is on. Langfuse and OTel attach (they run as no-ops without
    // credentials).
    expect(names).not.toContain("remote")
  })

  it("sends metadata-only batches for an enabled destination", async () => {
    mockIsTauri.mockReturnValue(true)
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        langfuse: true,
        langfuseConfig: {
          enabled: true,
          publicKey: "pk-native",
          secretKeyConfigured: true,
          baseUrl: "https://langfuse.example/",
        },
      })
    )
    const mod = await import("./bootstrap")
    mod.bootstrapLogger()
    const { getTransport } = await import("@cognia/logging/core")
    const transport = getTransport<InstanceType<typeof LangfuseTransport>>("langfuse")
    expect(transport).toBeDefined()

    transport?.log(
      spanToLogEntry({
        id: "1111222233334444",
        traceId: "deadbeefdeadbeefdeadbeefdeadbeef",
        spanId: "1111222233334444",
        startTime: Date.now(),
        endTime: Date.now() + 1,
        operationName: "invoke_agent",
        providerName: "anthropic",
        sessionId: "session-native",
        surface: "chat",
        inputPreview: "must stay local",
      })
    )
    await transport?.flush()

    expect(mockIngestLangfuseTraceBatch).toHaveBeenCalledWith({
      schemaVersion: 1,
      spans: [expect.objectContaining({ operationName: "invoke_agent" })],
      destination: { baseUrl: "https://langfuse.example/", publicKey: "pk-native" },
      timeoutMs: 10_000,
    })
    const batch = mockIngestLangfuseTraceBatch.mock.calls[0][0]
    expect(JSON.stringify(batch)).not.toContain("must stay local")
    expect(JSON.stringify(batch)).not.toContain("trace-create")
    expect(JSON.stringify(batch)).not.toContain("event-create")
  })

  // Audit A03: re-adding a Langfuse transport after a settings change kept the
  // old instance (old destination, old capture flags), and removing it
  // flushed its queue — which the Host delivered to whatever destination was
  // configured by then.
  describe("Langfuse destination changes (A03)", () => {
    const queuedSpan = () =>
      spanToLogEntry({
        id: "aaaabbbbccccdddd",
        traceId: "cafebabecafebabecafebabecafebabe",
        spanId: "aaaabbbbccccdddd",
        startTime: Date.now(),
        endTime: Date.now() + 1,
        operationName: "invoke_agent",
        providerName: "anthropic",
        sessionId: "session-a03",
        surface: "chat",
      })

    async function boot() {
      mockIsTauri.mockReturnValue(true)
      localStorage.setItem(
        "cognia-logging-transports",
        JSON.stringify({
          langfuse: true,
          langfuseConfig: {
            enabled: true,
            publicKey: "pk-old",
            secretKeyConfigured: true,
            baseUrl: "https://old-langfuse.example",
          },
        })
      )
      const mod = await import("./bootstrap")
      mod.bootstrapLogger()
      const core = await import("@cognia/logging/core")
      return { mod, core }
    }

    it("replaces the transport and discards the old queue when the destination changes", async () => {
      const { mod, core } = await boot()
      const before = core.getTransport<InstanceType<typeof LangfuseTransport>>("langfuse")
      before?.log(queuedSpan())
      expect(before?.getPendingCount()).toBe(1)

      const state = mod.getLoggingBootstrapState()
      mod.applyLoggingSettings({
        transports: {
          langfuseConfig: {
            ...state.transports.langfuseConfig,
            publicKey: "pk-new",
            baseUrl: "https://new-langfuse.example",
          },
        },
      })
      const after = core.getTransport<InstanceType<typeof LangfuseTransport>>("langfuse")
      expect(after).toBeDefined()
      expect(after).not.toBe(before)
      await before?.flush()
      await after?.flush()
      expect(mockIngestLangfuseTraceBatch).not.toHaveBeenCalled()
      expect(before?.getHealth().droppedByReason).toMatchObject({ "destination-changed": 1 })

      after?.log(queuedSpan())
      await after?.flush()
      expect(mockIngestLangfuseTraceBatch).toHaveBeenCalledWith(
        expect.objectContaining({
          destination: { baseUrl: "https://new-langfuse.example", publicKey: "pk-new" },
        })
      )
    })

    it("replaces the transport when only the content policy changes", async () => {
      const { mod, core } = await boot()
      const before = core.getTransport("langfuse")
      const state = mod.getLoggingBootstrapState()
      mod.applyLoggingSettings({
        transports: {
          langfuseConfig: { ...state.transports.langfuseConfig, captureModelContent: true },
        },
      })
      expect(core.getTransport("langfuse")).not.toBe(before)
      mod.applyLoggingSettings({ transports: {} })
      const same = core.getTransport("langfuse")
      mod.applyLoggingSettings({ transports: {} })
      expect(core.getTransport("langfuse")).toBe(same)
    })

    it("discards, rather than flushes, the queue when Langfuse is turned off", async () => {
      const { mod, core } = await boot()
      const before = core.getTransport<InstanceType<typeof LangfuseTransport>>("langfuse")
      before?.log(queuedSpan())
      mod.applyLoggingSettings({ transports: { langfuse: false } })
      await before?.flush()
      expect(core.getTransport("langfuse")).toBeUndefined()
      expect(mockIngestLangfuseTraceBatch).not.toHaveBeenCalled()
      expect(before?.getHealth().droppedByReason).toMatchObject({ "shutdown-discarded": 1 })
    })
  })

  it("does not attach the native exporter when the Rust Langfuse secret is absent", async () => {
    mockIsTauri.mockReturnValue(true)
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        langfuse: true,
        langfuseConfig: {
          enabled: true,
          publicKey: "pk-native",
          secretKeyConfigured: false,
          baseUrl: "https://langfuse.example/",
          environment: "test",
          captureModelContent: false,
          captureToolContent: false,
        },
      })
    )
    const mod = await import("./bootstrap")
    mod.bootstrapLogger()
    const { getTransport } = await import("@cognia/logging/core")
    const transport = getTransport<InstanceType<typeof LangfuseTransport>>("langfuse")

    transport?.log(
      spanToLogEntry({
        id: "1111222233334444",
        traceId: "deadbeefdeadbeefdeadbeefdeadbeef",
        spanId: "1111222233334444",
        startTime: Date.now(),
        endTime: Date.now() + 1,
        operationName: "invoke_agent",
        providerName: "anthropic",
        sessionId: "session-native",
        surface: "chat",
      })
    )
    await transport?.flush()

    expect(mockIngestLangfuseTraceBatch).not.toHaveBeenCalled()
  })

  it("persists user-applied settings to localStorage and reads them back", async () => {
    const mod = await import("./bootstrap")
    mod.bootstrapLogger()
    mod.applyLoggingSettings({
      config: { minLevel: "warn" },
      transports: { langfuse: false },
      retention: { maxEntries: 500, maxAgeDays: 1 },
      persist: true,
    })
    const transports = JSON.parse(localStorage.getItem(mod.LOGGING_TRANSPORTS_STORAGE_KEY) || "{}")
    const retention = JSON.parse(localStorage.getItem(mod.LOGGING_RETENTION_STORAGE_KEY) || "{}")
    const config = JSON.parse(localStorage.getItem(mod.LOGGING_CONFIG_STORAGE_KEY) || "{}")
    expect(transports.langfuse).toBe(false)
    expect(retention).toMatchObject({ maxEntries: 500, maxAgeDays: 1 })
    expect(config.minLevel).toBe("warn")
  })

  it("never carries a plaintext telemetry secret into the resolved settings", async () => {
    localStorage.setItem(
      "cognia-logging-transports",
      JSON.stringify({
        langfuseConfig: { publicKey: "pk", secretKey: "sk-plaintext" },
        agentTraceOtlpConfig: {
          grafanaCloud: { instanceId: "123", apiToken: "glc_plaintext" },
        },
      })
    )
    const mod = await import("./bootstrap")
    const state = mod.bootstrapLogger()
    expect(JSON.stringify(state.transports)).not.toContain("sk-plaintext")
    expect(JSON.stringify(state.transports)).not.toContain("glc_plaintext")
    expect(state.transports.langfuseConfig.secretKeyConfigured).toBe(false)
    expect(state.transports.agentTraceOtlpConfig.grafanaCloud.apiTokenConfigured).toBe(false)
  })

  it("re-reads persisted toggle state on a fresh module load", async () => {
    const m1 = await import("./bootstrap")
    m1.bootstrapLogger()
    m1.applyLoggingSettings({
      transports: { console: false, indexedDB: true },
      persist: true,
    })

    jest.resetModules()
    const m2 = await import("./bootstrap")
    const state = m2.bootstrapLogger()
    // The persisted toggle state is faithfully restored from localStorage.
    expect(state.transports.console).toBe(false)
    expect(state.transports.indexedDB).toBe(true)
  })

  it("clamps invalid persisted values back into range on the next bootstrap", async () => {
    // Simulate corrupt prior persistence — bufferSize out of range, minLevel
    // unrecognized. bootstrapLogger sanitizes on read.
    localStorage.setItem(
      "cognia-logging-config",
      JSON.stringify({ bufferSize: -5, minLevel: "spam", redaction: { maxDepth: -1 } })
    )
    const mod = await import("./bootstrap")
    const state = mod.bootstrapLogger()
    expect(state.config.bufferSize).toBeGreaterThanOrEqual(1)
    expect(state.config.redaction.maxDepth).toBeGreaterThanOrEqual(1)
    // 'spam' isn't a valid LogLevel — it falls back to the default.
    expect(["trace", "debug", "info", "warn", "error", "fatal"]).toContain(state.config.minLevel)
  })

  it("ignores corrupted localStorage payloads", async () => {
    localStorage.setItem("cognia-logging-transports", "{not json")
    const mod = await import("./bootstrap")
    const state = mod.bootstrapLogger()
    expect(state.transports.console).toBe(true)
    expect(state.transports.indexedDB).toBe(true)
  })

  it("samples per-module rates from the sampling storage key and clears them on reload when removed", async () => {
    const { logSampler } = await import("@cognia/logging/sampling")
    localStorage.setItem(
      "cognia-logging-sampling",
      JSON.stringify({ "noisy-module": 0, "ignored-key": "not-a-number" })
    )
    const mod = await import("./bootstrap")
    const state = mod.bootstrapLogger()
    expect(state.config.minLevel).toBeDefined()
    expect(logSampler.shouldLog("noisy-module", "info")).toBe(false)

    // Clearing the sampling key in another window must propagate back to defaults.
    localStorage.setItem(mod.LOGGING_SAMPLING_STORAGE_KEY, JSON.stringify({}))
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: mod.LOGGING_SAMPLING_STORAGE_KEY,
        newValue: JSON.stringify({}),
      })
    )
    expect(logSampler.shouldLog("noisy-module", "info")).toBe(true)
  })

  it("persists per-module levels to localStorage and reads them back", async () => {
    const mod = await import("./bootstrap")
    mod.bootstrapLogger()
    mod.applyLoggingSettings({
      config: { perModuleLevels: { network: "debug", "network:lark": "trace" } },
      persist: true,
    })
    const config = JSON.parse(localStorage.getItem(mod.LOGGING_CONFIG_STORAGE_KEY) || "{}")
    expect(config.perModuleLevels).toEqual({ network: "debug", "network:lark": "trace" })

    // Re-bootstrap from a fresh module registry: the rule must rehydrate.
    jest.resetModules()
    const reloaded = await import("./bootstrap")
    const state = reloaded.bootstrapLogger()
    expect(state.config.perModuleLevels).toMatchObject({
      network: "debug",
      "network:lark": "trace",
    })
  })

  it("drops invalid per-module level entries when reading malformed storage", async () => {
    localStorage.setItem(
      "cognia-logging-config",
      JSON.stringify({
        minLevel: "info",
        perModuleLevels: {
          network: "debug", // valid
          ai: "verbose", // invalid level -> dropped
          "": "trace", // empty key -> dropped
          "  ": "trace", // whitespace key -> dropped
          other: 5, // non-string -> dropped
        },
      })
    )
    const mod = await import("./bootstrap")
    const state = mod.bootstrapLogger()
    expect(state.config.perModuleLevels).toEqual({ network: "debug" })
  })
})

/**
 * The core carries its own copy of four settings that the transport/retention
 * records also express, and acts on one of them on every registry call. These
 * pin the two views together — the reason the "Console Output" switch used to
 * do nothing.
 */
describe("core config mirrors the transport + retention records", () => {
  it("keeps the console transport removed once the setting turns it off", async () => {
    const { applyLoggingSettings, getLoggingBootstrapState, listRegisteredTransports } =
      await import("./bootstrap")
    const { getTransportHealthSnapshot } = await import("@cognia/logging")

    const state = getLoggingBootstrapState()
    expect(listRegisteredTransports()).toContain("console")

    applyLoggingSettings({
      transports: { ...state.transports, console: false },
      persist: false,
    })

    // `applyTransportSettings` removes console first and then calls
    // `addTransport` for six more sinks; each of those runs
    // `ensureInitialized()` → `syncBuiltinTransports()`, which re-added the
    // console transport from the core's own `enableConsole` flag.
    expect(listRegisteredTransports()).not.toContain("console")

    // The settings panel polls health every few seconds, which is another
    // `ensureInitialized()` — and was enough on its own to bring it back.
    getTransportHealthSnapshot()
    expect(listRegisteredTransports()).not.toContain("console")
  })

  it("restores the console transport when the setting turns it back on", async () => {
    const { applyLoggingSettings, getLoggingBootstrapState, listRegisteredTransports } =
      await import("./bootstrap")

    const state = getLoggingBootstrapState()
    applyLoggingSettings({ transports: { ...state.transports, console: false }, persist: false })
    expect(listRegisteredTransports()).not.toContain("console")

    applyLoggingSettings({ transports: { ...state.transports, console: true }, persist: false })
    expect(listRegisteredTransports()).toContain("console")
  })

  it("derives all four legacy mirror fields from the records that own them", async () => {
    const { applyLoggingSettings, getLoggingBootstrapState } = await import("./bootstrap")

    const state = getLoggingBootstrapState()
    const next = applyLoggingSettings({
      transports: { ...state.transports, console: false, indexedDB: false, remote: true },
      retention: { ...state.retention, maxEntries: 4242 },
      persist: false,
    })

    expect(next.config.enableConsole).toBe(false)
    expect(next.config.enableStorage).toBe(false)
    expect(next.config.enableRemote).toBe(true)
    expect(next.config.maxStorageEntries).toBe(4242)
  })
})

describe("IndexedDB write batching", () => {
  /** Wrap the real transport so both the create and the update path are visible. */
  function captureIndexedDbOptions() {
    const created: unknown[] = []
    const updated: unknown[] = []
    jest.doMock("./transports", () => {
      const actual = jest.requireActual("./transports")
      return {
        ...actual,
        createIndexedDBTransport: (options: unknown) => {
          created.push(options)
          const transport = actual.createIndexedDBTransport(options)
          const original = transport.updateOptions.bind(transport)
          transport.updateOptions = (next: unknown) => {
            updated.push(next)
            original(next)
          }
          return transport
        },
      }
    })
    return { created, updated }
  }

  it("builds the transport from the persisted buffer size and flush interval", async () => {
    // Both fields were sanitized on read and written on save, but never
    // reached the only transport that consumes them, so batching always ran
    // at the transport's own defaults.
    localStorage.setItem(
      "cognia-logging-config",
      JSON.stringify({ bufferSize: 7, flushInterval: 12_345 })
    )
    const { created } = captureIndexedDbOptions()

    const { getLoggingBootstrapState } = await import("./bootstrap")
    getLoggingBootstrapState()

    expect(created.at(-1)).toMatchObject({ bufferSize: 7, flushInterval: 12_345 })
  })

  it("pushes a later change onto the transport already running", async () => {
    const { updated } = captureIndexedDbOptions()

    const { applyLoggingSettings, getLoggingBootstrapState } = await import("./bootstrap")
    const state = getLoggingBootstrapState()

    applyLoggingSettings({
      config: { ...state.config, bufferSize: 9, flushInterval: 4_000 },
      transports: { ...state.transports, indexedDB: true },
      persist: false,
    })

    expect(updated.at(-1)).toMatchObject({ bufferSize: 9, flushInterval: 4_000 })
  })

  it("still carries the retention bounds alongside them", async () => {
    const { updated } = captureIndexedDbOptions()

    const { applyLoggingSettings, getLoggingBootstrapState } = await import("./bootstrap")
    const state = getLoggingBootstrapState()

    applyLoggingSettings({
      config: { ...state.config, bufferSize: 9 },
      retention: { maxEntries: 2_000, maxAgeDays: 3 },
      transports: { ...state.transports, indexedDB: true },
      persist: false,
    })

    expect(updated.at(-1)).toMatchObject({
      bufferSize: 9,
      maxEntries: 2_000,
      retentionDays: 3,
    })
  })
})

it("installs the Host log replay policy before transport bootstrap", async () => {
  const mod = await import("./bootstrap")
  mod.bootstrapLogger({ enableConsole: false })
  const { runLogEgress } = await import("@cognia/logging/context")
  const send = jest.fn(async () => "sent")
  await expect(
    runLogEgress([{ hostEgressSource: { version: 1, runIds: [], blocked: true } }] as never, send)
  ).resolves.toBeUndefined()
  expect(send).not.toHaveBeenCalled()
  await expect(runLogEgress([{} as never], send)).resolves.toBe("sent")
})

describe("cross-window withdrawal and fail-closed transport persistence (A02, SC01)", () => {
  it("tears down withdrawn PostHog BYO exporter when a peer window updates storage (audit A02)", async () => {
    const mod = await import("./bootstrap")
    const { getBehaviorEventExporterHealthSnapshot } =
      await import("@/lib/telemetry/events/track-event")
    const initialTransports = {
      ...mod.DEFAULT_TRANSPORT_SETTINGS,
      posthogConfig: {
        managed: { productAnalytics: false, aiObservability: false },
        byo: {
          productAnalytics: true,
          aiObservability: false,
          host: "https://byo.posthog.example",
          projectToken: "phc_peer_token",
        },
      },
    }
    localStorage.setItem(mod.LOGGING_TRANSPORTS_STORAGE_KEY, JSON.stringify(initialTransports))
    mod.bootstrapLogger()
    expect(getBehaviorEventExporterHealthSnapshot()["posthog-byo"]).toBeDefined()

    const withdrawnTransports = {
      ...initialTransports,
      posthogConfig: {
        ...initialTransports.posthogConfig,
        byo: {
          ...initialTransports.posthogConfig.byo,
          productAnalytics: false,
        },
      },
    }
    const nextRaw = JSON.stringify(withdrawnTransports)
    localStorage.setItem(mod.LOGGING_TRANSPORTS_STORAGE_KEY, nextRaw)
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: mod.LOGGING_TRANSPORTS_STORAGE_KEY,
        newValue: nextRaw,
      })
    )

    expect(getBehaviorEventExporterHealthSnapshot()["posthog-byo"]).toBeUndefined()
    expect(mod.getLoggingBootstrapState().transports.posthogConfig.byo.productAnalytics).toBe(false)
  })

  it("fails closed on disk if persisting a destination withdrawal throws QuotaExceededError (audit SC01)", async () => {
    const mod = await import("./bootstrap")
    const { getBehaviorEventExporterHealthSnapshot } =
      await import("@/lib/telemetry/events/track-event")
    const initialTransports = {
      ...mod.DEFAULT_TRANSPORT_SETTINGS,
      posthogConfig: {
        managed: { productAnalytics: false, aiObservability: false },
        byo: {
          productAnalytics: true,
          aiObservability: false,
          host: "https://byo.posthog.example",
          projectToken: "phc_sc01_token",
        },
      },
    }
    localStorage.setItem(mod.LOGGING_TRANSPORTS_STORAGE_KEY, JSON.stringify(initialTransports))
    mod.bootstrapLogger()
    expect(getBehaviorEventExporterHealthSnapshot()["posthog-byo"]).toBeDefined()

    const realSetItem = Storage.prototype.setItem
    const setItemSpy = jest.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key === mod.LOGGING_TRANSPORTS_STORAGE_KEY) {
        throw new DOMException("quota exceeded", "QuotaExceededError")
      }
      return realSetItem.call(this, key, value)
    })

    try {
      expect(() =>
        mod.applyLoggingSettings({
          transports: {
            ...initialTransports,
            posthogConfig: {
              ...initialTransports.posthogConfig,
              byo: {
                ...initialTransports.posthogConfig.byo,
                productAnalytics: false,
              },
            },
          },
          persist: true,
        })
      ).toThrow("quota exceeded")
    } finally {
      setItemSpy.mockRestore()
    }

    // Current window stopped sending AND stale disk config was removed so a
    // subsequent re-init / restart does not resurrect the withdrawn BYO sink.
    expect(getBehaviorEventExporterHealthSnapshot()["posthog-byo"]).toBeUndefined()
    expect(localStorage.getItem(mod.LOGGING_TRANSPORTS_STORAGE_KEY)).toBeNull()

    mod.bootstrapLogger()
    expect(getBehaviorEventExporterHealthSnapshot()["posthog-byo"]).toBeUndefined()
    expect(mod.getLoggingBootstrapState().transports.posthogConfig.byo.productAnalytics).toBe(false)
  })

  it("does not activate a newly enabled destination when persisting throws", async () => {
    const mod = await import("./bootstrap")
    const { getBehaviorEventExporterHealthSnapshot } =
      await import("@/lib/telemetry/events/track-event")
    mod.bootstrapLogger()
    expect(getBehaviorEventExporterHealthSnapshot()["posthog-byo"]).toBeUndefined()

    const setItemSpy = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota exceeded", "QuotaExceededError")
    })
    try {
      expect(() =>
        mod.applyLoggingSettings({
          transports: {
            ...mod.DEFAULT_TRANSPORT_SETTINGS,
            posthogConfig: {
              managed: { productAnalytics: false, aiObservability: false },
              byo: {
                productAnalytics: true,
                aiObservability: false,
                host: "https://byo.posthog.example",
                projectToken: "phc_unsaved_token",
              },
            },
          },
          persist: true,
        })
      ).toThrow("quota exceeded")
    } finally {
      setItemSpy.mockRestore()
    }

    expect(getBehaviorEventExporterHealthSnapshot()["posthog-byo"]).toBeUndefined()
  })

  it("disables a repointed PostHog BYO destination in memory and on disk if persistence fails (review R1-2)", async () => {
    const mod = await import("./bootstrap")
    const { getBehaviorEventExporterHealthSnapshot } =
      await import("@/lib/telemetry/events/track-event")
    const initialTransports = {
      ...mod.DEFAULT_TRANSPORT_SETTINGS,
      posthogConfig: {
        managed: { productAnalytics: false, aiObservability: false },
        byo: {
          productAnalytics: true,
          aiObservability: false,
          host: "https://old.posthog.example",
          projectToken: "phc_old_token",
        },
      },
    }
    localStorage.setItem(mod.LOGGING_TRANSPORTS_STORAGE_KEY, JSON.stringify(initialTransports))
    mod.bootstrapLogger()

    const realSetItem = Storage.prototype.setItem
    const spy = jest.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key === mod.LOGGING_TRANSPORTS_STORAGE_KEY) {
        throw new DOMException("quota exceeded", "QuotaExceededError")
      }
      return realSetItem.call(this, key, value)
    })
    try {
      expect(() =>
        mod.applyLoggingSettings({
          transports: {
            ...initialTransports,
            posthogConfig: {
              ...initialTransports.posthogConfig,
              byo: {
                ...initialTransports.posthogConfig.byo,
                host: "https://unsaved-new.posthog.example",
              },
            },
          },
          persist: true,
        })
      ).toThrow("quota exceeded")
    } finally {
      spy.mockRestore()
    }

    expect(localStorage.getItem(mod.LOGGING_TRANSPORTS_STORAGE_KEY)).toBeNull()
    expect(getBehaviorEventExporterHealthSnapshot()["posthog-byo"]).toBeUndefined()
    expect(mod.getLoggingBootstrapState().transports.posthogConfig.byo.productAnalytics).toBe(false)
  })

  it("writes retention before transports so a quota error on retention never leaves new transports on disk (review R1-2)", async () => {
    const mod = await import("./bootstrap")
    mod.bootstrapLogger()

    const realSetItem = Storage.prototype.setItem
    const spy = jest.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key === mod.LOGGING_RETENTION_STORAGE_KEY) {
        throw new DOMException("quota exceeded", "QuotaExceededError")
      }
      return realSetItem.call(this, key, value)
    })
    try {
      expect(() =>
        mod.applyLoggingSettings({
          transports: {
            ...mod.DEFAULT_TRANSPORT_SETTINGS,
            posthogConfig: {
              managed: { productAnalytics: false, aiObservability: false },
              byo: {
                productAnalytics: true,
                aiObservability: false,
                host: "https://new.posthog.example",
                projectToken: "phc_partial_token",
              },
            },
          },
          persist: true,
        })
      ).toThrow("quota exceeded")
    } finally {
      spy.mockRestore()
    }

    expect(localStorage.getItem(mod.LOGGING_TRANSPORTS_STORAGE_KEY)).toBeNull()
  })

  it("syncs langfuseConfig.enabled when disabling langfuse so peer windows and reloads stay off (review R1-8)", async () => {
    const mod = await import("./bootstrap")
    mod.bootstrapLogger()
    mod.applyLoggingSettings({
      transports: {
        langfuse: true,
        langfuseConfig: {
          ...mod.DEFAULT_TRANSPORT_SETTINGS.langfuseConfig,
          enabled: true,
          publicKey: "pk-test",
        },
      },
      persist: true,
    })

    mod.applyLoggingSettings({
      transports: { langfuse: false },
      persist: true,
    })

    const stored = JSON.parse(localStorage.getItem(mod.LOGGING_TRANSPORTS_STORAGE_KEY) || "{}")
    expect(stored.langfuse).toBe(false)
    expect(stored.langfuseConfig.enabled).toBe(false)
    expect(mod.bootstrapLogger().transports.langfuse).toBe(false)
  })
})
