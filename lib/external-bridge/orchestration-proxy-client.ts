/**
 * Sidecar-side client for the orchestration proxy (Thread D4).
 *
 * The External Bridge orchestration handlers (`agent_dispatch` / `team_run` /
 * `plugin_tool_invoke`) need renderer-resident entry points that the Node MCP
 * sidecar cannot reach. When running inside the Cognia desktop sidecar, the
 * Rust side bound a dedicated `orchestration_proxy` TCP port and passed its
 * address + shared-secret token through the env (`COGNIA_ORCH_PROXY` /
 * `COGNIA_ORCH_PROXY_TOKEN`). This module delegates connection lifecycle,
 * single-flight multiplexing, timeouts, and LF framing to
 * {@link createSharedTcpProxyClient}.
 *
 * When the env is unset (standalone npm plugin, web/mobile — no Cognia desktop
 * runtime), `proxyToRenderer` returns a structured desktop-required error so
 * the external agent sees a clear reason instead of a silent failure.
 */

import { createSharedTcpProxyClient, tcpProxyRequestId } from "./tcp-ndjson-proxy-client"

/** Minimum shape every orchestration handler output shares. */
interface OrchestrationOutput {
  ok: boolean
  error?: string
}

const DESKTOP_REQUIRED =
  "Orchestration tools require the Cognia desktop renderer — set COGNIA_ORCH_PROXY + " +
  "COGNIA_ORCH_PROXY_TOKEN in the sidecar env. Standalone mode is not supported."

const sharedClient = createSharedTcpProxyClient({
  label: "orchestration_proxy",
  envVarName: "COGNIA_ORCH_PROXY",
  // Match Rust `orchestration_proxy::RENDERER_TIMEOUT` (600s) so long-running
  // agent/team/plan orchestration calls are not prematurely cut off at 60s.
  requestTimeoutMs: 600_000,
})

/**
 * Forward one orchestration command to the renderer over the proxy socket.
 *
 * On success returns the renderer handler's output (`T`). When the proxy env
 * is missing, or the socket / proxy errors, returns a `{ ok: false, error }`
 * envelope shaped like `T` so callers get a uniform failure.
 */
export async function proxyToRenderer<T extends OrchestrationOutput>(
  command: string,
  input: Record<string, unknown>,
  signal?: AbortSignal
): Promise<T> {
  try {
    return await proxyToHost<T>(command, input, signal)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) } as T
  }
}

/**
 * Forward a trusted sidecar operation to the active Cognia host and return its
 * canonical handler result. Unlike `proxyToRenderer`, failures reject because
 * most MCP handlers return domain values rather than `{ ok, error }` envelopes.
 */
export async function proxyToHost<T>(
  command: string,
  input: Record<string, unknown>,
  signal?: AbortSignal
): Promise<T> {
  const addr = typeof process !== "undefined" ? process.env?.COGNIA_ORCH_PROXY : undefined
  const token = typeof process !== "undefined" ? process.env?.COGNIA_ORCH_PROXY_TOKEN : undefined

  if (!addr || !token) {
    throw new Error(DESKTOP_REQUIRED)
  }

  const resp = await sharedClient.send(
    addr,
    {
      id: tcpProxyRequestId(),
      token,
      command,
      args: input,
    },
    signal
  )
  if (!resp.ok) {
    throw new Error(resp.error ?? "host proxy error")
  }
  return resp.result as T
}

/** Exposed for tests so the cached connection can be reset between cases. */
export const __testing__ = {
  resetProxyClient(): void {
    sharedClient.reset()
  },
}
