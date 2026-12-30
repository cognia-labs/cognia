/**
 * The external-agent host of an operator's `cognia-agent serve` (ADR-0059 D4,
 * ADR-0281).
 *
 * cognia-server owns the sandboxes, so an agent whose run was placed in one is
 * started, written to and stopped there. Every other agent stays a child of
 * this process, as in the rest of the CLI: the server offers no version
 * probes, installers or terminals for them.
 */

import {
  installExternalAgentHost,
  type InstalledExternalAgentHost,
} from "@/lib/ai/agent/external/host/installed-host"
import { withSpawnOrigin, withSpawnPlacement } from "@/lib/sandbox/spawn-placement-registry"
import { isAgentProcessId } from "../runtime/external/agent-processes"

/** The slice of the control plane this host uses. */
export interface ServerProcessPlane {
  call<T>(command: string, args: Record<string, unknown>): Promise<T>
  subscribe<T>(event: string, handler: (payload: T) => void): () => void
  whenSubscribed(channels: readonly string[]): Promise<void>
}

const CONTROL_COMMANDS: ReadonlySet<string> = new Set([
  "send_to_external_agent",
  "kill_external_agent",
  "get_external_agent_status",
])

export function createServeExternalAgentHost(
  local: InstalledExternalAgentHost,
  server: ServerProcessPlane
): InstalledExternalAgentHost {
  /** The processes the server runs. The rest are this process's own. */
  const sandboxed = new Set<string>()
  /** Subscriptions the server has not confirmed yet. */
  const subscribing = new Set<Promise<void>>()

  async function spawn(args: Record<string, unknown>): Promise<unknown> {
    const placed = withSpawnPlacement(args)
    const { id, sandbox } = placed.config as { id: string; sandbox?: unknown }
    if (sandbox === undefined) {
      sandboxed.delete(id)
      return local.process.invoke("spawn_external_agent", placed)
    }
    // Known before the answer: output can arrive first, and a start that timed
    // out here may still be running there and has to be stopped there.
    sandboxed.add(id)
    await Promise.all(subscribing)
    return server.call("spawn_external_agent", withSpawnOrigin(placed))
  }

  return Object.freeze({
    ...local,
    kind: "serve",
    process: Object.freeze({
      ...local.process,
      invoke: <T>(name: string, args: Record<string, unknown>): Promise<T> => {
        if (name === "spawn_external_agent") return spawn(args) as Promise<T>
        if (CONTROL_COMMANDS.has(name) && sandboxed.has(String(args.agentId))) {
          return server.call<T>(name, args)
        }
        // What runs in a sandbox is not in this machine's process list.
        if (
          name === "external_agent_processes" &&
          [...sandboxed].some((id) => isAgentProcessId(id, String(args.agentId)))
        ) {
          return Promise.resolve(null as T)
        }
        return local.process.invoke<T>(name, args)
      },
      listen: async <T>(event: string, handler: (payload: T) => void): Promise<() => void> => {
        const offLocal = await local.process.listen<T>(event, handler)
        // The server also reports the processes other devices started there.
        const offServer = server.subscribe<T>(event, (payload) => {
          if (sandboxed.has((payload as { agentId: string }).agentId)) handler(payload)
        })
        const ready = server.whenSubscribed([event])
        subscribing.add(ready)
        // One that failed stays, so a start cannot run with nobody reading it.
        void ready.then(
          () => subscribing.delete(ready),
          () => undefined
        )
        return () => {
          offLocal()
          offServer()
          subscribing.delete(ready)
        }
      },
    }),
  })
}

/** Install the host for this process; returns the uninstall function. */
export async function installServeExternalAgentHost(
  server: ServerProcessPlane
): Promise<() => void> {
  const { cliExternalAgentHost } = await import("../runtime/external/host-branch")
  return installExternalAgentHost(createServeExternalAgentHost(cliExternalAgentHost(), server))
}
