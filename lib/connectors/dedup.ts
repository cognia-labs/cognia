/**
 * Inbound dedup layer — Task 28 (extended in v38 for connector callbacks).
 *
 * Delegates to `lib/db/inbound-ledger.ts:recordInbound` and schedules a lazy
 * prune every PRUNE_EVERY calls to keep the windowed rows capped at 10,000
 * (delivered-message rows have their own cap, see `pruneOldest`).
 *
 * Accepts an optional `namespace` so callers handling connector callbacks
 * (Slack block_actions, Lark card actions, Telegram callback_query,
 * Discord component interactions) can dedupe on the same machinery without
 * needing a parallel table.
 */

import type { InboundLedgerNamespace, InboundLedgerRow } from "@/lib/db/connector-types"
import {
  getLedgerRow,
  isInboundRecorded,
  pruneOldest,
  recordInbound,
} from "@/lib/db/inbound-ledger"
import { getDb } from "@/lib/db/schema"

const PRUNE_EVERY = 200
const LEDGER_CAP = 10_000

let callCount = 0

/**
 * Read-only duplicate probe — `true` when the tuple is already recorded.
 * Delegated so the bus's callback pipeline can check without committing
 * (the commit happens only on a terminal outcome, keeping transient
 * failures retryable). Does not count toward the lazy-prune cadence.
 */
export async function isRecordedInbound(
  adapterId: string,
  platformMessageId: string,
  namespace: InboundLedgerNamespace = "inbound",
  conversationKey?: string
): Promise<boolean> {
  return isInboundRecorded(adapterId, platformMessageId, namespace, conversationKey)
}

/**
 * Record an inbound message (or callback) and return whether it is new.
 *
 * @param adapterId         the adapter instance.
 * @param platformMessageId the platform-native id we dedup on.
 * @param namespace         sliding-window bucket; defaults to `"inbound"`
 *                          for back-compat with every pre-v38 caller.
 * @param conversationKey   optional per-conversation dedup scope — pass it
 *                          for inbound messages (Telegram / Slack ids are
 *                          only unique per chat); omit for callback trigger
 *                          ids, which are globally unique per adapter.
 *
 * @returns `true` if this is the first time we've seen
 *          (adapterId, namespace, platformMessageId[, conversationKey]),
 *          `false` otherwise.
 */
export async function recordAndCheckInbound(
  adapterId: string,
  platformMessageId: string,
  namespace: InboundLedgerNamespace = "inbound",
  conversationKey?: string,
  facts?: Pick<InboundLedgerRow, "callbackState">
): Promise<boolean> {
  callCount++

  const isNew = await recordInbound(adapterId, platformMessageId, namespace, conversationKey, facts)

  // Lazy prune on every PRUNE_EVERY-th call
  if (callCount % PRUNE_EVERY === 0) {
    // Awaited so the cap is enforced before this call returns.
    // Non-fatal: a prune failure is logged silently.
    await pruneOldest(LEDGER_CAP).catch(() => undefined)
  }

  return isNew
}

/** The recorded click `triggerId`, or `undefined` when it may still be handled. */
export async function recordedCallback(
  adapterId: string,
  triggerId: string
): Promise<InboundLedgerRow | undefined> {
  return getLedgerRow(adapterId, triggerId, "callback")
}

/**
 * Record that the click `triggerId` is about to be acted on, so that nothing
 * runs it a second time. Rejects when it cannot be written: the click must not
 * be acted on then.
 */
export async function recordCallbackStarted(adapterId: string, triggerId: string): Promise<void> {
  await recordAndCheckInbound(adapterId, triggerId, "callback", undefined, {
    callbackState: "started",
  })
}

/** Record that a started click has ended, however it ended. */
export async function recordCallbackSettled(adapterId: string, triggerId: string): Promise<void> {
  const row = await recordedCallback(adapterId, triggerId)
  if (row?.callbackState === "started")
    await getDb().inboundLedger.update(row.id, { callbackState: "settled" })
}

/** Test-only: reset the call counter so prune-threshold tests are deterministic. */
export function __resetPruneCounterForTesting(): void {
  callCount = 0
}
