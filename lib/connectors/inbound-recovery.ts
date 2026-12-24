/**
 * Inbound messages that stalled mid-flight, as the person sees them, and their
 * decision on one the paired Host keeps.
 */

import type { ConnectorInboundJobRow } from "@/lib/db/connector-types"
import { transport } from "@/lib/tauri/transport-instance"

export type InboundRecoveryJob = Pick<
  ConnectorInboundJobRow,
  "id" | "conversationKey" | "sourceMessageId" | "executionRunId" | "recoveryReason" | "updatedAt"
>

/** What became of a decision. A Host older than the codes sends no `reason`. */
export interface InboundRecoveryOutcome {
  changed: boolean
  reason?: string
}

const listeners = new Set<() => void>()

/** Told after each decision: the Host pushes no event for one. */
export function onRemoteRecoveryResolved(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Whether the Host took the decision, and why not when it refused. */
export async function resolveRemoteRecovery(
  job: InboundRecoveryJob,
  action: "continue" | "retry" | "dismiss"
): Promise<InboundRecoveryOutcome> {
  const { id, conversationKey, updatedAt } = job
  try {
    return await transport.call<InboundRecoveryOutcome>(
      "connector_inbound_recovery_resolve",
      {
        id,
        conversationKey,
        updatedAt,
        action,
        ...(action === "retry" ? { confirmed: true } : {}),
      },
      { idempotencyKey: crypto.randomUUID() }
    )
  } finally {
    for (const listener of [...listeners]) listener()
  }
}
