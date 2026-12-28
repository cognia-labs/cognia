/**
 * Delivered-message ledger — "did WE send message X into conversation Y?"
 *
 * Backs the exact `reply-to-bot` trigger rule (`policy-eval.ts`). Every
 * successful platform delivery that yields a real `platformMessageId` is
 * recorded here; when an inbound event arrives with a `replyTo` whose parent
 * sender is unknown (the wire shape carried no author — OneBot reply
 * segments, Matrix after a restart, …), the bus asks {@link wasDeliveredByUs}
 * and, on a hit, stamps `replyTo.parentSenderId = event.selfId` before the
 * policy evaluator runs.
 *
 * Storage reuses `inboundLedger` under the dedicated `"outbound"` namespace
 * (compound index `[adapterId+namespace+platformMessageId]`, Dexie v38) so no
 * new table is needed. Rows are scoped by `conversationKey` because several
 * platforms (Telegram, OneBot) only guarantee message-id uniqueness per chat.
 * The rows are also how a plugin's reply to or edit of a bot message is
 * placed in its conversation (ADR-0239, `message-placement.ts`), so they have
 * their own 50k-row cap in `pruneOldest`, apart from the 10k window of
 * inbound rows. Old bot messages still age out eventually: that relaxes the
 * rule back to "not a reply to the bot" (never a false positive), and a
 * plugin's reply to one is then placed by the platform, if it can be.
 */

import { CONVERSATION_KEY_SEP } from "@cognia/plugin-contract/types/connectors/event"
import type { OutboundResult } from "@cognia/plugin-contract/types/connectors/outbound"

import { getDb } from "@/lib/db/schema"
import {
  getLedgerRow,
  isInboundRecorded,
  listRecordedIds,
  messageIdInConversation,
  recordInbound,
} from "@/lib/db/inbound-ledger"
import { mutationConversationMatches } from "./inbound-revision"

export const DELIVERED_LEDGER_NAMESPACE = "outbound" as const
/**
 * The platform chats deliveries through a conversation landed in, when the
 * adapter reports one (`OutboundResult.platformChatId`). A conversation that
 * names a person (a Lark open id) learns its chat only this way; one row per
 * conversation and chat, never pruned.
 */
export const LANDED_CHAT_LEDGER_NAMESPACE = "landed-chat" as const

/**
 * Record a platform message id we successfully delivered. Idempotent — a
 * second call for the same tuple is a no-op. Never throws: a ledger failure
 * must not fail the delivery that already happened. `sessionId` names the chat
 * whose answer it is, so a click on its card goes on there.
 */
export async function recordDeliveredMessage(
  adapterId: string,
  conversationKey: string,
  platformMessageId: string,
  { platformChatId, sessionId }: { platformChatId?: string; sessionId?: string } = {}
): Promise<void> {
  if (!adapterId || !conversationKey) return
  try {
    if (platformMessageId) {
      const isNew = await recordInbound(
        adapterId,
        platformMessageId,
        DELIVERED_LEDGER_NAMESPACE,
        conversationKey,
        sessionId ? { sessionId } : {}
      )
      // An adapter may have recorded it first, not knowing whose answer it is.
      if (!isNew && sessionId) {
        const row = await getLedgerRow(
          adapterId,
          platformMessageId,
          DELIVERED_LEDGER_NAMESPACE,
          conversationKey
        )
        if (row && !row.sessionId) await getDb().inboundLedger.update(row.id, { sessionId })
      }
    }
    if (platformChatId) {
      await recordInbound(adapterId, platformChatId, LANDED_CHAT_LEDGER_NAMESPACE, conversationKey)
    }
  } catch {
    /* best-effort — the delivery already succeeded */
  }
}

/**
 * Record every message a send became, so a reply to its third part is as much a
 * reply to the bot as one to its first. A failed send counts for the parts that
 * arrived.
 */
export async function recordDelivery(
  adapterId: string,
  conversationKey: string,
  result: Pick<OutboundResult, "platformMessageId" | "platformMessageIds" | "platformChatId">,
  sessionId?: string
): Promise<void> {
  const ids = new Set([...(result.platformMessageIds ?? []), result.platformMessageId ?? ""])
  if (ids.size > 1) ids.delete("")
  for (const id of ids)
    await recordDeliveredMessage(adapterId, conversationKey, id, {
      platformChatId: result.platformChatId,
      sessionId,
    })
}

/** The chat whose answer the bot's message is, when that is known. Never throws. */
export async function sessionOfDeliveredMessage(
  adapterId: string,
  conversationKey: string,
  platformMessageId: string
): Promise<string | undefined> {
  return getLedgerRow(
    adapterId,
    platformMessageId,
    DELIVERED_LEDGER_NAMESPACE,
    conversationKey
  ).then(
    (row) => row?.sessionId,
    () => undefined
  )
}

/**
 * The platform chats deliveries through `conversationKey` landed in. Never
 * throws (a Dexie failure reads as none known).
 */
export async function landedChatsOf(adapterId: string, conversationKey: string): Promise<string[]> {
  if (!adapterId || !conversationKey) return []
  try {
    return await listRecordedIds(adapterId, LANDED_CHAT_LEDGER_NAMESPACE, conversationKey)
  } catch {
    return []
  }
}

/**
 * `true` when `platformMessageId` was delivered by us into `conversationKey`.
 * A key without a thread covers the chat's threads: a Telegram or Matrix
 * reaction names the chat only, whichever topic the message is in. Never
 * throws (a Dexie failure reads as "unknown", i.e. `false`).
 */
export async function wasDeliveredByUs(
  adapterId: string,
  conversationKey: string,
  platformMessageId: string
): Promise<boolean> {
  if (!adapterId || !conversationKey || !platformMessageId) return false
  try {
    if (
      await isInboundRecorded(
        adapterId,
        platformMessageId,
        DELIVERED_LEDGER_NAMESPACE,
        conversationKey
      )
    )
      return true
    const threads = `${conversationKey}${CONVERSATION_KEY_SEP}`
    const suffix = `#${messageIdInConversation(conversationKey, platformMessageId)}`
    const inThread = await getDb()
      .inboundLedger.where("[adapterId+namespace+platformMessageId]")
      .between(
        [adapterId, DELIVERED_LEDGER_NAMESPACE, threads],
        [adapterId, DELIVERED_LEDGER_NAMESPACE, `${threads}\uffff`]
      )
      .filter(
        (row) =>
          row.platformMessageId.endsWith(suffix) &&
          mutationConversationMatches(
            conversationKey,
            row.platformMessageId.slice(0, -suffix.length)
          )
      )
      .first()
    return inThread !== undefined
  } catch {
    return false
  }
}

/**
 * Look up the `conversationKey` where `adapterId` delivered `platformMessageId`
 * (IM11). Used when a platform reaction/read webhook omits `chat_id` and gives
 * only the target `message_id`.
 */
export async function findDeliveredConversationKey(
  adapterId: string,
  platformMessageId: string
): Promise<string | undefined> {
  if (!adapterId || !platformMessageId) return undefined
  try {
    const suffix = `#${platformMessageId}`
    const row = await getDb()
      .inboundLedger.where("[adapterId+namespace+platformMessageId]")
      .between(
        [adapterId, DELIVERED_LEDGER_NAMESPACE, ""],
        [adapterId, DELIVERED_LEDGER_NAMESPACE, "\uffff"]
      )
      .filter((entry) => entry.platformMessageId.endsWith(suffix))
      .first()
    if (!row) return undefined
    const sep = row.platformMessageId.lastIndexOf(suffix)
    return sep > 0 ? row.platformMessageId.slice(0, sep) : undefined
  } catch {
    return undefined
  }
}
