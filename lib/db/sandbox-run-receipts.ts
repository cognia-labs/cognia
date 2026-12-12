import Dexie from "dexie"

import { getDb } from "./schema"
import type { SandboxRunReceipt } from "@/lib/sandbox/run-receipt"

/**
 * Sandbox run receipts (ADR-0269 C8): what each sandboxed run of an external
 * agent was held to, waited for, used and ended with.
 *
 * Keyed by the agent that ran and, when a turn started the sandbox, the
 * execution run of that turn. A sandbox outlives a turn (an agent's process
 * serves the turns that follow), so a receipt is not one of a run's events:
 * the run detail shows the receipts of sandboxes its turn started, the agent
 * detail its latest one.
 */

/** How many receipts are kept; the oldest by `endedAt` go first. */
export const SANDBOX_RUN_RECEIPT_CAP = 2_000

export interface SandboxRunReceiptRow {
  /** `<agentId>:<requestedAtMs>:<endedAtMs>`: the same run's receipt, delivered twice, is one row. */
  id: string
  agentId: string
  /** The execution run whose turn started the sandbox; absent when no turn did (a reconnect nobody waited on). */
  runId?: string
  endedAt: number
  receivedAt: number
  receipt: SandboxRunReceipt
}

export interface RecordSandboxRunReceiptInput {
  agentId: string
  runId?: string
  receipt: SandboxRunReceipt
}

function receiptId(agentId: string, receipt: SandboxRunReceipt): string {
  return `${agentId}:${receipt.requestedAtMs}:${receipt.endedAtMs}`
}

/** Store one receipt and trim the table to {@link SANDBOX_RUN_RECEIPT_CAP}. */
export async function recordSandboxRunReceipt(
  input: RecordSandboxRunReceiptInput,
  now: number = Date.now()
): Promise<SandboxRunReceiptRow> {
  const row: SandboxRunReceiptRow = {
    id: receiptId(input.agentId, input.receipt),
    agentId: input.agentId,
    ...(input.runId ? { runId: input.runId } : {}),
    endedAt: input.receipt.endedAtMs,
    receivedAt: now,
    receipt: input.receipt,
  }
  const db = getDb()
  await db.transaction("rw", db.sandboxRunReceipts, async () => {
    await db.sandboxRunReceipts.put(row)
    const over = (await db.sandboxRunReceipts.count()) - SANDBOX_RUN_RECEIPT_CAP
    if (over > 0) {
      const oldest = await db.sandboxRunReceipts.orderBy("endedAt").limit(over).primaryKeys()
      await db.sandboxRunReceipts.bulkDelete(oldest)
    }
  })
  return row
}

/** The receipt of `agentId`'s most recently ended run. */
export async function latestSandboxRunReceipt(
  agentId: string
): Promise<SandboxRunReceiptRow | undefined> {
  return getDb()
    .sandboxRunReceipts.where("[agentId+endedAt]")
    .between([agentId, Dexie.minKey], [agentId, Dexie.maxKey])
    .last()
}

/** The receipts of sandboxes `runId`'s turn started, oldest first. */
export async function listSandboxRunReceiptsForRun(runId: string): Promise<SandboxRunReceiptRow[]> {
  return getDb()
    .sandboxRunReceipts.where("[runId+endedAt]")
    .between([runId, Dexie.minKey], [runId, Dexie.maxKey])
    .toArray()
}
