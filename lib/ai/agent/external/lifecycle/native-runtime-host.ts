/**
 * The lifecycle plane's runtime host on a machine that has processes.
 *
 * Two hosts qualify — Tauri desktop and the headless Node backend — and both answer
 * the same command names through {@link agentInvoke}, so this module is written
 * once for both. A browser or Capacitor shell has neither, and gets no runtime
 * host at all; the service then refuses to inspect with `platform_unsupported`
 * rather than pretending.
 *
 * The host runs the catalogued probe, and `assessRuntimeVersion` turns the
 * output into a verdict. DeepSeek Harness has an installer of its own, so its
 * state comes from that installer's record.
 *
 * @see crates/cognia-external-agent/src/version_probe.rs for the desktop probe
 */

import {
  createRuntimeHost,
  type RuntimeHostDependencies,
} from "@cognia/agent-runtime-kit/lifecycle/runtime-host"
import type { ExternalAgentRuntimeCatalogEntry } from "@cognia/plugin-contract/types/agent/external-agent-lifecycle"

import { agentInvoke, supportsExternalAgents } from "../agent-transport"
import { runtimeCatalog } from "../config/install-catalog"
import type { RuntimeProbeObservation } from "../config/runtime-version"
import type { LifecycleRuntimeHost } from "./service"

/** Command name; also registered in the headless backend under this name. */
export const PROBE_COMMAND = "external_agent_probe_runtime_version"

/** What the host reports back. Mirrors `RuntimeVersionProbe` in Rust. */
export interface NativeVersionProbe {
  output?: string | null
  executablePath?: string | null
  executableDigest?: string | null
  exitCode?: number | null
  detail?: string | null
}

/** Ports this module needs, injected so the wiring is testable off-host. */
export interface NativeRuntimeHostDependencies {
  invoke: <T>(name: string, args: Record<string, unknown>) => Promise<T>
  managedInstalls?: RuntimeHostDependencies["managedInstalls"]
  now?: () => Date
}

// ============================================================================
// Version probe
// ============================================================================

/**
 * Run one runtime's catalogued version probe on this host.
 *
 * Only the runtime id crosses the boundary. The command, its arguments and its
 * timeout are read from the compiled-in catalog on the host side, so this can
 * never widen into an arbitrary-exec call — the same rule the DeepSeek Harness
 * commands follow.
 *
 * A host that cannot answer reports `null`: an older host without the command,
 * or a dropped connection, says nothing about what is installed.
 */
export function createNativeProbe(
  deps: Pick<NativeRuntimeHostDependencies, "invoke">
): RuntimeHostDependencies["probeVersion"] {
  return async (entry: ExternalAgentRuntimeCatalogEntry) => {
    try {
      const probe = await deps.invoke<NativeVersionProbe>(PROBE_COMMAND, {
        runtimeId: entry.runtimeId,
      })
      return {
        output: probe.output ?? undefined,
        executablePath: probe.executablePath ?? undefined,
        executableDigest: probe.executableDigest ?? undefined,
      } satisfies Omit<RuntimeProbeObservation, "parser" | "checkedAt">
    } catch {
      return null
    }
  }
}

// ============================================================================
// Assembly
// ============================================================================

/** Build the runtime host from explicit ports. */
export function createNativeRuntimeHost(deps: NativeRuntimeHostDependencies): LifecycleRuntimeHost {
  return createRuntimeHost({
    catalog: runtimeCatalog,
    probeVersion: createNativeProbe(deps),
    managedInstalls: deps.managedInstalls,
    now: deps.now ?? (() => new Date()),
  })
}

/**
 * The runtime host for whichever host this is, or `undefined` when there is
 * none.
 *
 * `undefined` is meaningful: the service refuses every runtime operation with
 * `platform_unsupported` rather than reporting an empty or "missing" state that
 * a browser shell has no standing to assert.
 */
export async function createHostRuntimeHost(): Promise<LifecycleRuntimeHost | undefined> {
  if (!supportsExternalAgents()) return undefined

  const [{ dshInstallState }, { dshManagedLaunchHost }] = await Promise.all([
    import("@cognia/agent-dsh/install"),
    import("../integrations/dsh"),
  ])

  return createNativeRuntimeHost({
    invoke: agentInvoke,
    managedInstalls: {
      "deepseek-harness": async () =>
        dshInstallState(await dshManagedLaunchHost.readRuntimeFacts()),
    },
  })
}

/**
 * `<os>-<arch>` for this machine.
 *
 * Falls back to the Node-style platform when the OS plugin is unavailable
 * (the headless host runs in Node and has no Tauri plugins).
 */
export async function resolvePlatformKey(): Promise<string> {
  try {
    const { getOsInfo } = await import("@/lib/tauri/os")
    const info = await getOsInfo()
    if (info) return `${info.platform}-${info.arch}`
  } catch {
    // Fall through to the process-level answer.
  }
  if (typeof process !== "undefined" && process.platform) {
    return `${process.platform}-${process.arch}`
  }
  return "unknown-unknown"
}
