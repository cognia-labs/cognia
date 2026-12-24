/** What people have added to a Squad run's token limit since it was set. */

import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"

import { getDb } from "@/lib/db/schema"

export interface BudgetExtension {
  interruptId: string
  extraTokens: number
}

/** The extension an answered question granted, or `undefined`. */
export function approvedBudgetExtension(
  interrupt: Pick<ExecutionRunInterrupt, "id" | "reviewKind" | "status" | "decision">
): BudgetExtension | undefined {
  if (interrupt.reviewKind !== "budget_extension" || interrupt.status !== "approved") return
  const { decision } = interrupt
  return decision?.kind === "budget_extension" && decision.extraTokens > 0
    ? { interruptId: interrupt.id, extraTokens: decision.extraTokens }
    : undefined
}

export async function listApprovedBudgetExtensions(
  executionRunId: string
): Promise<BudgetExtension[]> {
  const interrupts = await getDb()
    .executionRunInterrupts.where("runId")
    .equals(executionRunId)
    .toArray()
  return interrupts.flatMap((interrupt) => approvedBudgetExtension(interrupt) ?? [])
}
