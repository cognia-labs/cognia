"use client"

import { useLiveQuery } from "dexie-react-hooks"

import {
  latestSandboxRunReceipt,
  listSandboxRunReceiptsForRun,
  type SandboxRunReceiptRow,
} from "@/lib/db/sandbox-run-receipts"

const NONE: readonly SandboxRunReceiptRow[] = []

/**
 * The receipt of `agentId`'s most recently ended sandboxed run (ADR-0269 C8),
 * kept current as receipts arrive. `undefined` while loading, with no agent,
 * or when it never ran in a sandbox.
 */
export function useLatestSandboxRunReceipt(
  agentId: string | undefined
): SandboxRunReceiptRow | undefined {
  return useLiveQuery(() => (agentId ? latestSandboxRunReceipt(agentId) : undefined), [agentId])
}

/** The receipts of sandboxes `runId`'s turn started, oldest first. */
export function useSandboxRunReceiptsForRun(
  runId: string | undefined
): readonly SandboxRunReceiptRow[] {
  return useLiveQuery(() => (runId ? listSandboxRunReceiptsForRun(runId) : NONE), [runId]) ?? NONE
}
