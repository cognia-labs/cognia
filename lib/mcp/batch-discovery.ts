/**
 * On-demand batch MCP connectivity probe runner.
 *
 * Never runs automatically on page open: callers invoke `runBatchMcpDiscovery`
 * explicitly (e.g. from the "Test enabled" button). Bounded to at most
 * `MCP_BATCH_PROBE_CONCURRENCY` (3) in-flight probes at once so spawning stdio
 * servers or querying remote endpoints does not saturate the host.
 *
 * Each recorded probe state carries a deterministic config fingerprint so any
 * subsequent edit to a server's transport/command/URL/headers — or disabling
 * the server — automatically invalidates its previous check result.
 */

import type { McpServer } from "@cognia/agent-config-types"
import type { McpDiscoveryResult } from "./discovery"

export const MCP_BATCH_PROBE_CONCURRENCY = 3

export type McpProbeState =
  | { status: "checking"; fingerprint: string }
  | { status: "ok"; fingerprint: string; toolCount: number; durationMs: number }
  | { status: "error"; fingerprint: string; error?: string }

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  const keys = Object.keys(value as Record<string, unknown>).sort()
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
    .join(",")}}`
}

/** Stable fingerprint of the fields that govern a server's connectivity. */
export function mcpServerConfigFingerprint(
  server: Pick<McpServer, "transport" | "config">
): string {
  return `${server.transport}:${stableJson(server.config)}`
}

/** Return `state` only if the server is enabled and still matches its probed config. */
export function activeProbeStateForServer(
  server: Pick<McpServer, "enabled" | "transport" | "config">,
  state: McpProbeState | undefined
): McpProbeState | undefined {
  if (!state || !server.enabled) return undefined
  return state.fingerprint === mcpServerConfigFingerprint(server) ? state : undefined
}

export interface BatchMcpDiscoveryOptions {
  concurrency?: number
  signal?: AbortSignal
  /** Optional liveness check so deleted/disabled/edited servers are skipped cleanly. */
  isStillValid?: (server: McpServer, fingerprint: string) => boolean
  onUpdate: (serverId: string, state: McpProbeState | undefined) => void
  onSuccess?: (server: McpServer, result: McpDiscoveryResult) => void | Promise<void>
}

export interface BatchMcpDiscoverySummary {
  total: number
  passed: number
  failed: number
  cancelled: number
}

/**
 * Probe `servers` with bounded concurrency. Cancelled checks clear their
 * server's probe state back to unchecked (`undefined`). Post-probe persistence
 * errors in `onSuccess` are isolated so a reachable server is never double-counted.
 */
export async function runBatchMcpDiscovery(
  servers: readonly McpServer[],
  probeOne: (server: McpServer, signal?: AbortSignal) => Promise<McpDiscoveryResult>,
  options: BatchMcpDiscoveryOptions
): Promise<BatchMcpDiscoverySummary> {
  const concurrency = Math.max(1, options.concurrency ?? MCP_BATCH_PROBE_CONCURRENCY)
  const queue = [...servers]
  const summary: BatchMcpDiscoverySummary = {
    total: servers.length,
    passed: 0,
    failed: 0,
    cancelled: 0,
  }

  const worker = async () => {
    for (;;) {
      if (options.signal?.aborted) return
      const server = queue.shift()
      if (!server) return
      const fingerprint = mcpServerConfigFingerprint(server)
      if (options.isStillValid && !options.isStillValid(server, fingerprint)) {
        options.onUpdate(server.id, undefined)
        summary.cancelled += 1
        continue
      }
      options.onUpdate(server.id, { status: "checking", fingerprint })
      let result: McpDiscoveryResult
      try {
        result = await probeOne(server, options.signal)
      } catch (err) {
        if (
          options.signal?.aborted ||
          (options.isStillValid && !options.isStillValid(server, fingerprint))
        ) {
          options.onUpdate(server.id, undefined)
          summary.cancelled += 1
          if (options.signal?.aborted) return
          continue
        }
        summary.failed += 1
        options.onUpdate(server.id, {
          status: "error",
          fingerprint,
          error: err instanceof Error ? err.message : String(err),
        })
        continue
      }

      if (
        options.signal?.aborted ||
        (options.isStillValid && !options.isStillValid(server, fingerprint))
      ) {
        options.onUpdate(server.id, undefined)
        summary.cancelled += 1
        if (options.signal?.aborted) return
        continue
      }

      if (result.ok) {
        summary.passed += 1
        options.onUpdate(server.id, {
          status: "ok",
          fingerprint,
          toolCount: result.toolCount,
          durationMs: result.durationMs,
        })
        try {
          await options.onSuccess?.(server, result)
        } catch {
          // Persistence failure does not change the connectivity outcome.
        }
      } else {
        summary.failed += 1
        options.onUpdate(server.id, {
          status: "error",
          fingerprint,
          ...(result.error?.trim() ? { error: result.error.trim() } : {}),
        })
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, servers.length) }, () => worker()))
  summary.cancelled += queue.length
  return summary
}
