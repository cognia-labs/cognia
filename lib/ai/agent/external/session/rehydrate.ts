/**
 * External-agent rehydration — host-agnostic (ADR-0059).
 *
 * Brings persisted external-agent configs back into the running
 * `ExternalAgentManager` on boot and keeps them in sync with plugin-contributed
 * protocol adapters. The desktop `ExternalAgentInitializer` runs this from its
 * React effect (with a StrictMode-safe once-guard + per-effect subscription);
 * the headless Node backend runs {@link startExternalAgentRehydration} directly from a
 * boot runtime. Both work because `acp-client` already spawns/connects through
 * the transport seam (`agentInvoke`/`agentListen`), so the manager drives the
 * same commands whether they resolve to Tauri `invoke` or a companion RPC call.
 */

import type {
  ExternalAgentConfig,
  ExternalAgentConnectionStatus,
} from "@cognia/plugin-contract/types/agent/external-agent"
import { getExternalAgentManager, type ExternalAgentManager } from "../manager"
import {
  getExternalAgentExecutionBlockReason,
  isExternalAgentExecutable,
} from "../config/config-normalizer"
import { onProtocolAdapterRegistryChange } from "../protocol-adapter"
import { getExternalAgentLifecycleService, type ReadinessVerdict } from "../lifecycle/service"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"

/** Bound the per-agent startup connect so one hanging agent cannot leave the
 * UI stuck on "connecting" forever. The manager keeps its own retry running. */
const STARTUP_CONNECT_TIMEOUT_MS = 30000

/** Reject if `promise` does not settle within `ms`. Does not cancel the work. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * Bring one persisted external-agent config into the running manager: register
 * it through the lifecycle service, resolve its blocked/executable state into
 * the store, and auto-connect when the user opted in. Safe to call concurrently
 * for different agents and idempotent for one already in the manager.
 *
 * A config that is switched off, was deleted meanwhile, or is not ready is not
 * registered; the service has recorded the reason on the last of these. Nothing
 * is written about a config that is no longer in the store: a status or an error
 * would outlive the agent it describes.
 */
export async function rehydrateExternalAgent(
  config: ExternalAgentConfig,
  manager: ExternalAgentManager,
  shouldContinue: () => boolean
): Promise<void> {
  const saved = () => useExternalAgentStore.getState().getAgent(config.id)
  const report = (status: ExternalAgentConnectionStatus) => {
    if (saved()) useExternalAgentStore.getState().setConnectionStatus(config.id, status)
  }
  const fail = (error: unknown) => {
    if (!saved()) return
    report("error")
    useExternalAgentStore.setState({
      lastError: error instanceof Error ? error.message : String(error),
    })
  }

  let verdict: ReadinessVerdict | undefined
  try {
    verdict = await (await getExternalAgentLifecycleService()).restore(config.id)
  } catch (error) {
    fail(error)
    return
  }
  if (!shouldContinue()) {
    return
  }
  // The saved row, not the one this run started from: it may have been edited.
  const current = saved()
  if (!current) return
  if (verdict?.status !== "ready") {
    report("disconnected")
    return
  }

  const runtimeInstance = manager.getAgent(config.id)
  // A turn that needs this agent is registering it, and connects it itself.
  if (!runtimeInstance) return
  if (runtimeInstance.validity?.executable === false && runtimeInstance.validity.blockingReason) {
    report(runtimeInstance.connectionStatus)
    return
  }

  const executionBlockedReason = getExternalAgentExecutionBlockReason(current)
  if (executionBlockedReason) {
    report(current.protocol === "acp" ? "disconnected" : "error")
    return
  }

  if (!useExternalAgentStore.getState().autoConnectOnStartup) {
    report(runtimeInstance.connectionStatus)
    return
  }

  if (!isExternalAgentExecutable(current)) {
    report("error")
    return
  }

  try {
    await withTimeout(
      manager.connect(config.id),
      STARTUP_CONNECT_TIMEOUT_MS,
      `External agent connect timed out: ${config.id}`
    )
    if (!shouldContinue()) {
      return
    }
    report(manager.getAgent(config.id)?.connectionStatus ?? "connected")
  } catch (error) {
    // An edit or a removal ended this attempt; whatever replaced it reports.
    if (manager.getAgent(config.id) !== runtimeInstance) return
    fail(error)
  }
}

/**
 * Continue the cleanup of agents deleted in an earlier session: a process that
 * would not stop, a keyring that was locked, a folder that was in use. What
 * still fails stays on record for the settings page.
 */
export async function resumeExternalAgentRemovals(): Promise<void> {
  if (Object.keys(useExternalAgentStore.getState().pendingRemovals).length === 0) return
  try {
    await (await getExternalAgentLifecycleService()).resumeRemovals()
  } catch (error) {
    useExternalAgentStore.setState({
      lastError: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Start external-agent rehydration for a host that runs it exactly once (the
 * headless Node backend — no React StrictMode double-invoke). Runs the one-time
 * startup rehydration and subscribes to protocol-adapter registry changes so a
 * plugin enabling its adapter mid-session brings its agents back. Returns a
 * dispose that stops the subscription.
 *
 * The manager (and its health-check interval) is instantiated lazily — only
 * when there is actually an agent to rehydrate — so a brain with no persisted
 * external agents leaves no timers running.
 */
export function startExternalAgentRehydration(): () => void {
  let isActive = true
  const shouldContinue = () => isActive

  void resumeExternalAgentRemovals()
  const persistedAgents = useExternalAgentStore.getState().getAllAgents()
  if (persistedAgents.length > 0) {
    const manager = getExternalAgentManager()
    for (const config of persistedAgents) {
      void rehydrateExternalAgent(config, manager, shouldContinue)
    }
  }

  const unsubscribe = onProtocolAdapterRegistryChange((change) => {
    if (change.kind !== "register" || !isActive) {
      return
    }
    const candidates = useExternalAgentStore
      .getState()
      .getAllAgents()
      .filter((config) => change.protocols.includes(config.protocol))
    if (candidates.length === 0) {
      return
    }
    const manager = getExternalAgentManager()
    for (const config of candidates) {
      if (!manager.getAgent(config.id)) {
        void rehydrateExternalAgent(config, manager, shouldContinue)
      }
    }
  })

  return () => {
    isActive = false
    unsubscribe()
  }
}
