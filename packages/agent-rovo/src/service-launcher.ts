/**
 * Spawns and verifies a dedicated local `acli rovodev serve` HTTP service per session.
 * Binds a random loopback port with a private bearer token and proves listener ownership before use.
 */

import type {
  AgentFetch,
  AgentProcessHost,
  AgentLaunchEnvironmentResolver,
} from "@cognia/agent-contracts/host"
import type { RovoDevServiceLauncher } from "./client"
/** Host callbacks required to validate local execution and resolve launch environment variables. */
export interface RovoServiceHost {
  assertLocal(id: string): void
  resolveEnvironment: AgentLaunchEnvironmentResolver
}
/** Error thrown when a local Rovo listener fails bearer-token ownership verification. */
export class RovoOwnershipError extends Error {
  readonly code = "rovo_ownership_unproven"
}
async function proveRovoOwnership(
  fetch: AgentFetch,
  endpoint: string,
  token: string,
  signal?: AbortSignal
): Promise<void> {
  const url = endpoint + "/v3/sessions/list"
  for (const headers of [
    new Headers(),
    new Headers({ Authorization: `Bearer ${crypto.randomUUID()}` }),
  ]) {
    const denied = await fetch(url, { headers, signal, timeout: 1000, redirect: "error" })
    await denied.body?.cancel()
    if (![401, 403].includes(denied.status))
      throw new RovoOwnershipError(
        "Rovo listener did not reject a missing or incorrect bearer token"
      )
  }
  const allowed = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
    timeout: 1000,
    redirect: "error",
  })
  const result: unknown = allowed.status === 200 ? await allowed.json() : undefined
  if (
    allowed.status !== 200 ||
    !result ||
    typeof result !== "object" ||
    !Array.isArray((result as { sessions?: unknown }).sessions)
  )
    throw new RovoOwnershipError("Rovo listener did not accept its owned bearer token")
}
/** Creates a session-scoped launcher that spawns `acli rovodev serve` and proves bearer-token ownership. */
export function createRovoDevServiceLauncher(
  processHost: AgentProcessHost,
  fetch: AgentFetch,
  host: RovoServiceHost
): RovoDevServiceLauncher {
  return async (config, cwd, signal) => {
    if (config.network?.endpoint) {
      throw new Error(
        "Rovo app integration requires its owned local service; external endpoints are not supported"
      )
    }
    host.assertLocal(config.id)
    const command = config.process?.command,
      args = config.process?.args ?? []
    if (
      !processHost.available ||
      !command ||
      command.split(/[\\/]/).pop() !== "acli" ||
      args.length !== 2 ||
      args[0] !== "rovodev" ||
      args[1] !== "serve"
    )
      throw new Error("Rovo native service requires the fixed acli rovodev serve command")
    const token = crypto.randomUUID(),
      random = crypto.getRandomValues(new Uint32Array(1))[0],
      port = 40000 + (random % 1001)
    const endpoint = `http://127.0.0.1:${port}`,
      headers = { Authorization: `Bearer ${token}` },
      id = `${config.id}:rovo-native:${crypto.randomUUID()}`
    const env = await host.resolveEnvironment(config, config.process?.env ?? {})
    let exited = false,
      failure: Error | undefined,
      closed = false,
      off: (() => void) | undefined
    const close = async () => {
      if (closed) return
      closed = true
      try {
        if (!exited) await processHost.kill(id)
      } finally {
        off?.()
      }
    }
    try {
      off = await processHost.onExit((event) => {
        if (event.processId === id) {
          exited = true
          failure = new Error(`Rovo service exited with code ${event.code}`)
        }
      })
      host.assertLocal(config.id)
      signal?.throwIfAborted()
      const registered = await processHost.spawn({
        id,
        command,
        args: ["rovodev", "serve", String(port), "--respect-configured-permissions"],
        cwd,
        env: { ...env, ROVODEV_SERVE_SESSION_TOKEN: token },
        sandboxPolicy: config.sandboxPolicy,
      })
      if (registered !== id) {
        await processHost.kill(registered)
        throw new Error("Rovo service process identity mismatch")
      }
      const deadline = Date.now() + (config.process?.startupTimeout ?? 15_000)
      for (;;) {
        signal?.throwIfAborted()
        if (failure) throw failure
        try {
          const response = await fetch(endpoint + "/healthcheck", {
            headers,
            signal,
            timeout: 500,
            redirect: "error",
          })
          if (
            response.ok &&
            ((await response.json()) as { status?: string }).status === "healthy"
          ) {
            await proveRovoOwnership(fetch, endpoint, token, signal)
            if (failure) throw failure
            return { endpoint, headers, close }
          }
        } catch (error) {
          if (error instanceof RovoOwnershipError) throw error
          if (failure) throw failure
        }
        if (Date.now() >= deadline)
          throw new Error(
            "Rovo service did not prove ownership with its private bearer token before startup timed out"
          )
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    } catch (error) {
      await close()
      throw error
    }
  }
}
