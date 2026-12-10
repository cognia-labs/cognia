import type { McpServer } from "@cognia/agent-config-types"
import type { McpDiscoveryResult } from "./discovery"
import {
  activeProbeStateForServer,
  mcpServerConfigFingerprint,
  runBatchMcpDiscovery,
  type McpProbeState,
} from "./batch-discovery"

function makeServer(id: string, url = `https://${id}.example.test`): McpServer {
  return {
    id,
    name: id,
    transport: "http",
    config: { url },
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  } as McpServer
}

describe("batch-discovery", () => {
  it("limits concurrent probes to the configured cap and records ok/error states", async () => {
    const servers = ["s1", "s2", "s3", "s4", "s5"].map((id) => makeServer(id))
    let inFlight = 0
    let maxInFlight = 0
    const states = new Map<string, McpProbeState | undefined>()

    const summary = await runBatchMcpDiscovery(
      servers,
      async (server): Promise<McpDiscoveryResult> => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 15))
        inFlight -= 1
        if (server.id === "s3") {
          return {
            ok: false,
            toolCount: 0,
            tools: [],
            resources: [],
            prompts: [],
            durationMs: 15,
            error: "HTTP 502",
          }
        }
        return { ok: true, toolCount: 4, tools: [], resources: [], prompts: [], durationMs: 15 }
      },
      {
        concurrency: 3,
        onUpdate: (id, state) => states.set(id, state),
      }
    )

    expect(maxInFlight).toBeLessThanOrEqual(3)
    expect(summary).toEqual({ total: 5, passed: 4, failed: 1, cancelled: 0 })
    expect(states.get("s1")?.status).toBe("ok")
    expect(states.get("s3")).toMatchObject({ status: "error", error: "HTTP 502" })
  })

  it("clears in-flight probe state on cancellation and skips remaining queued servers", async () => {
    const servers = ["s1", "s2", "s3"].map((id) => makeServer(id))
    const controller = new AbortController()
    const states = new Map<string, McpProbeState | undefined>()

    const summary = await runBatchMcpDiscovery(
      servers,
      async (_server, signal) => {
        controller.abort()
        if (signal?.aborted) throw new Error("aborted")
        return { ok: true, toolCount: 1, tools: [], resources: [], prompts: [], durationMs: 1 }
      },
      {
        concurrency: 1,
        signal: controller.signal,
        onUpdate: (id, state) => states.set(id, state),
      }
    )

    expect(summary.cancelled).toBe(3)
    expect(states.get("s1")).toBeUndefined()
    expect(states.has("s2")).toBe(false)
  })

  it("isolates onSuccess persistence errors so a reachable server is never double-counted as failed", async () => {
    const states = new Map<string, McpProbeState | undefined>()
    const summary = await runBatchMcpDiscovery(
      [makeServer("s1")],
      async () => ({
        ok: true,
        toolCount: 2,
        tools: [],
        resources: [],
        prompts: [],
        durationMs: 12,
      }),
      {
        onUpdate: (id, state) => states.set(id, state),
        onSuccess: async () => {
          throw new Error("dexie write failed")
        },
      }
    )
    expect(summary).toEqual({ total: 1, passed: 1, failed: 0, cancelled: 0 })
    expect(states.get("s1")?.status).toBe("ok")
  })

  it("suppresses stale probe writes when isStillValid returns false after an in-flight edit or disable", async () => {
    const states = new Map<string, McpProbeState | undefined>()
    let valid = true
    const summary = await runBatchMcpDiscovery(
      [makeServer("s1")],
      async () => {
        valid = false
        return { ok: true, toolCount: 3, tools: [], resources: [], prompts: [], durationMs: 5 }
      },
      {
        onUpdate: (id, state) => states.set(id, state),
        isStillValid: () => valid,
      }
    )
    expect(summary).toEqual({ total: 1, passed: 0, failed: 0, cancelled: 1 })
    expect(states.get("s1")).toBeUndefined()
  })

  it("counts an invalidated server throwing mid-flight as cancelled and continues remaining queue", async () => {
    const states = new Map<string, McpProbeState | undefined>()
    let s1Valid = true
    const summary = await runBatchMcpDiscovery(
      [makeServer("s1"), makeServer("s2")],
      async (server) => {
        if (server.id === "s1") {
          s1Valid = false
          throw new Error("socket closed")
        }
        return { ok: true, toolCount: 1, tools: [], resources: [], prompts: [], durationMs: 5 }
      },
      {
        concurrency: 1,
        onUpdate: (id, state) => states.set(id, state),
        isStillValid: (server) => (server.id === "s1" ? s1Valid : true),
      }
    )
    expect(summary).toEqual({ total: 2, passed: 1, failed: 0, cancelled: 1 })
    expect(states.get("s1")).toBeUndefined()
    expect(states.get("s2")?.status).toBe("ok")
  })

  it("leaves state.error undefined when a failed discovery result omits an error message", async () => {
    const states = new Map<string, McpProbeState | undefined>()
    const summary = await runBatchMcpDiscovery(
      [makeServer("s1")],
      async () => ({
        ok: false,
        toolCount: 0,
        tools: [],
        resources: [],
        prompts: [],
        durationMs: 10,
      }),
      {
        onUpdate: (id, state) => states.set(id, state),
      }
    )
    expect(summary).toEqual({ total: 1, passed: 0, failed: 1, cancelled: 0 })
    const st = states.get("s1")
    expect(st?.status).toBe("error")
    if (st?.status === "error") expect(st.error).toBeUndefined()
  })

  it("invalidates prior probe status when a server's connection config changes or it is disabled", () => {
    const before = makeServer("s1", "https://a.example.test")
    const after = makeServer("s1", "https://b.example.test")
    const disabled = { ...before, enabled: false }
    const state: McpProbeState = {
      status: "ok",
      fingerprint: mcpServerConfigFingerprint(before),
      toolCount: 3,
      durationMs: 42,
    }
    expect(activeProbeStateForServer(before, state)).toEqual(state)
    expect(activeProbeStateForServer(after, state)).toBeUndefined()
    expect(activeProbeStateForServer(disabled, state)).toBeUndefined()
  })
})
