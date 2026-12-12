/**
 * Files every sandboxed run's receipt (ADR-0269 C8).
 *
 * The Host reports a sandboxed start's placement as soon as the agent's
 * process runs, and the run's receipt once it has exited. A turn holds its run
 * on the agent while it runs ({@link spawnRunFor}), so the run a receipt
 * belongs to is read when the PLACEMENT arrives — the moment the sandbox
 * started — not when the receipt does: by then the turn may be over, or a
 * respawn may already have started the next sandbox under another turn.
 *
 * Always on wherever external agents run, so a receipt is kept whether or
 * not any surface showing it is open.
 */

import { loggers } from "@cognia/logging"

import type { recordSandboxRunReceipt } from "@/lib/db/sandbox-run-receipts"
import { readPlacementEvent } from "@/lib/sandbox/placement-report"
import { readSandboxReceiptEvent } from "@/lib/sandbox/run-receipt"
import { spawnRunFor } from "@/lib/sandbox/spawn-placement-registry"

const log = loggers.agent.child("sandbox-receipts")

type Listen = (handler: (payload: unknown) => void) => Promise<() => void>

export interface SandboxReceiptSources {
  /** `external-agent://placement` events. */
  placements: Listen
  /** `external-agent://sandbox-receipt` events. */
  receipts: Listen
}

export interface SandboxReceiptRecorderDeps {
  runFor: (processId: string) => string | undefined
  record: typeof recordSandboxRunReceipt
}

// Loaded on the first receipt, so the agent manager that starts the recorder
// does not bring the database in with it.
const recordInDatabase: typeof recordSandboxRunReceipt = async (input, now) =>
  (await import("@/lib/db/sandbox-run-receipts")).recordSandboxRunReceipt(input, now)

/**
 * Listen for placements and receipts and store each receipt. Resolves once
 * both subscriptions are live, to a function that ends them.
 */
export async function startSandboxReceiptRecorder(
  sources: SandboxReceiptSources,
  deps: SandboxReceiptRecorderDeps = { runFor: spawnRunFor, record: recordInDatabase }
): Promise<() => void> {
  // The run each agent's current sandbox started under; an entry with no run
  // means it started while no turn held the agent.
  const startedUnder = new Map<string, string | undefined>()
  const placements = await sources.placements((payload) => {
    const report = readPlacementEvent(payload)
    if (report?.kind === "sandbox") startedUnder.set(report.agentId, deps.runFor(report.agentId))
  })
  let receipts: () => void
  try {
    receipts = await sources.receipts((payload) => {
      const event = readSandboxReceiptEvent(payload)
      if (!event) {
        log.warn("Ignored a malformed sandbox receipt")
        return
      }
      const runId = startedUnder.has(event.agentId)
        ? startedUnder.get(event.agentId)
        : deps.runFor(event.agentId)
      startedUnder.delete(event.agentId)
      void deps
        .record({ agentId: event.agentId, ...(runId ? { runId } : {}), receipt: event.receipt })
        .catch((error: unknown) => {
          log.error("Could not store a sandbox receipt", error, { agentId: event.agentId })
        })
    })
  } catch (error) {
    placements()
    throw error
  }
  return () => {
    placements()
    receipts()
  }
}
