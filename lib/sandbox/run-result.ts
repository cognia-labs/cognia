/**
 * What external-agent runs got (ADR-0281 §8): the decision of the window that
 * started them, and the Host's reports of what became of them. A forecast
 * (`./run-forecast.ts`) says what the next one would get.
 */

import { onTauriEvent } from "@/lib/tauri/events"
import { onTransportChange, transport } from "@/lib/tauri/transport-instance"
import {
  getActiveRemoteTransport,
  subscribeActiveRemoteTransport,
} from "@/lib/tauri/transport-routing"
import {
  SANDBOX_PLACEMENT_CHANNEL,
  type IsolationTier,
} from "@cognia/plugin-contract/types/sandbox/environment-spec"

import type { SandboxPlacementOutcome } from "./environment-placement"
import {
  readPlacementEvent,
  recordPlacementReport,
  sandboxPlacementReport,
  type SandboxPlacementReport,
} from "./placement-report"
import {
  readSandboxReceiptEvent,
  SANDBOX_RECEIPT_CHANNEL,
  type SandboxExitReason,
  type SandboxRunReceipt,
} from "./run-receipt"
import {
  placementIdentity,
  processesInSandboxesOf,
  processesSpawnedFor,
} from "./spawn-placement-registry"

export type RunResult =
  /** On the Host itself, and why when a sandbox was asked for. */
  | { kind: "process"; fallback?: string }
  /** `provider` is absent for the Host's own container. */
  | { kind: "sandbox"; tier?: IsolationTier; provider?: string }
  | Omit<Extract<SandboxPlacementOutcome, { kind: "refused" }>, "notices">
  | { kind: "not_started"; code?: string; message?: string }
  /** Asked for; the Host has not reported yet, or it waits for room. */
  | { kind: "starting" }

// The first local transport is the scope of this Host's own reports. A
// companion transport that replaces it never reads them.
const initialTransport = transport

/** The Host whose reports count now; `undefined` for this one. */
export function placementHost(): object | undefined {
  return getActiveRemoteTransport() ?? (transport === initialTransport ? undefined : transport)
}

export function subscribePlacementHost(notify: () => void): () => void {
  const stops = [subscribeActiveRemoteTransport(notify), onTransportChange(notify)]
  return () => stops.forEach((stop) => stop())
}

let watching: Promise<unknown> | undefined
/** How each process ended that has not started again since. */
const ended = new Map<object | undefined, Map<string, SandboxRunReceipt>>()
const instanceListeners = new Set<() => void>()

/** Told when a sandbox started, waits, or ended. Needs {@link watchPlacements}. */
export function onSandboxInstances(listener: () => void): () => void {
  instanceListeners.add(listener)
  return () => void instanceListeners.delete(listener)
}

/**
 * Keep what the Hosts report about sandboxes from now on, whether or not
 * something shows it: what is opened later has to find it.
 */
export function watchPlacements(): Promise<unknown> {
  watching ??= Promise.all([
    onTauriEvent<unknown>(SANDBOX_PLACEMENT_CHANNEL, (payload) => {
      const report = readPlacementEvent(payload)
      if (!report) return
      const host = placementHost()
      ended.get(host)?.delete(report.agentId)
      recordPlacementReport(report, host)
      instanceListeners.forEach((notify) => notify())
    }),
    onTauriEvent<unknown>(SANDBOX_RECEIPT_CHANNEL, (payload) => {
      const event = readSandboxReceiptEvent(payload)
      if (!event) return
      const host = placementHost()
      const known = ended.get(host) ?? new Map<string, SandboxRunReceipt>()
      ended.set(host, known.set(event.agentId, event.receipt))
      instanceListeners.forEach((notify) => notify())
    }),
  ]).catch((error: unknown) => {
    watching = undefined
    throw error
  })
  return watching
}

/** The sandboxes that external agents of one project run in, as far as they were started here. */
export interface SandboxInstances {
  running: number
  /** Of the running ones: started with other settings than the next run would be. */
  outdated: number
  /** Starts that wait for room. */
  waiting: number
  /** How the last one ended, while none is running. */
  last?: { reason: SandboxExitReason; endedAtMs: number }
}

/** `specDigest`: what the next run would get. */
export function sandboxInstances(projectId: string, specDigest?: string): SandboxInstances {
  const host = placementHost()
  const found: SandboxInstances = { running: 0, outdated: 0, waiting: 0 }
  let last: SandboxInstances["last"]
  for (const process of processesInSandboxesOf(projectId)) {
    const report = sandboxPlacementReport(process, host)
    const receipt = ended.get(host)?.get(process)
    if (receipt) {
      const { endedAtMs, exit } = receipt
      if (endedAtMs > (last?.endedAtMs ?? 0)) last = { reason: exit.reason, endedAtMs }
    } else if (report?.kind === "waiting") {
      found.waiting += 1
    } else if (report?.kind === "sandbox") {
      found.running += 1
      if (specDigest && report.specDigest && report.specDigest !== specDigest) found.outdated += 1
    }
  }
  return { ...found, ...(last && found.running === 0 && { last }) }
}

export function runResult(
  outcome: SandboxPlacementOutcome,
  agentId: string,
  directory: string | null
): RunResult {
  switch (outcome.kind) {
    case "off":
      return { kind: "process" }
    case "fallback":
      return { kind: "process", fallback: outcome.code }
    case "refused": {
      const { notices: _notices, ...refused } = outcome
      return refused
    }
    case "placed": {
      const host = placementHost()
      const processes = processesSpawnedFor(
        agentId,
        placementIdentity(outcome.placement),
        directory
      )
      for (const process of processes) {
        const report = sandboxPlacementReport(process, host)
        // A process that was started again keeps its id, and its last report
        // until the next one arrives.
        const { specDigest } = outcome.placement.spec
        if (report && (report.specDigest ?? specDigest) === specDigest) return reported(report)
      }
      return { kind: "starting" }
    }
  }
}

function reported({ kind, code, message, tier, provider }: SandboxPlacementReport): RunResult {
  switch (kind) {
    case "sandbox":
      return { kind, ...(tier && { tier }), ...(provider && { provider }) }
    case "fallback":
      return { kind: "process", fallback: code ?? "" }
    case "not_started":
      return { kind, ...(code && { code }), ...(message && { message }) }
    default:
      return { kind: "starting" }
  }
}

export function __resetPlacementWatchForTests(): void {
  watching = undefined
  ended.clear()
}
