import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/adapter"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { ConnectorConversationStateRow } from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"
import {
  ensureConnectorInboundJob,
  markConnectorInboundJobHistoryOnly,
} from "@/lib/db/connector-inbound-jobs"
import { findSessionByConversationKey, insertInboundMessage } from "./runtime"
import { appendAudit } from "./audit"
import { gateInboundEvent } from "./at-gate"
import type { ConversationAdmissionReason } from "./conversation-admission"
import { parseControlCommand, isSafetyControlCommand } from "./commands/parse"

export const DEFAULT_HISTORY_CATCHUP_MS = 24 * 60 * 60 * 1_000
export const DEFAULT_HISTORY_EXECUTION_LIMIT = 100
const MAX_HISTORY_PAGES = 20

export type BackfillDispatchOutcome = "executed" | "deduped" | "skipped" | "failed"

export interface HistoryRecoveryBus {
  listAdapters(): PlatformAdapter[]
  dispatchBackfilledInbound(event: NormalizedInboundEvent): Promise<BackfillDispatchOutcome | void>
}

async function persistHistoryOnly(event: NormalizedInboundEvent, reason: string): Promise<void> {
  const ensured = await ensureConnectorInboundJob(event, "queue", { historyOnly: true })
  if (!ensured.inserted && ensured.job.status !== "history_only") return
  await markConnectorInboundJobHistoryOnly(ensured.job.id, reason)
  const session = await findSessionByConversationKey(event.conversationKey)
  if (!session) return
  const duplicate = await getDb()
    .messages.where("platformMessageId")
    .equals(event.messageId)
    .filter((message) => message.sessionId === session.id)
    .first()
  if (!duplicate) await insertInboundMessage(event, session.id, event.timestamp)
}

/** Admission's own answer to a message that came after its topic's window closed. */
const CLOSED_TOPIC_REASONS: ReadonlySet<string | undefined> = new Set<ConversationAdmissionReason>([
  "topic_activation_expired",
  "topic_activation_required",
])

/** Whether admission, not this pass, turned the message away because its topic had closed. */
async function closedTopicTurnedAway(event: NormalizedInboundEvent): Promise<boolean> {
  const { job } = await ensureConnectorInboundJob(event, "queue", { historyOnly: true })
  return job.status === "history_only" && CLOSED_TOPIC_REASONS.has(job.recoveryReason)
}

function isEligibleForRecovery(
  state: ConnectorConversationStateRow,
  cutoff: number,
  activeBoundConversations: ReadonlySet<string>
): boolean {
  if (!state.deliveryTarget) return false
  // Private chats are always eligible.
  if (state.deliveryTarget.address?.scopeKind === "private") return true
  // Conversations carrying an active run binding stay eligible regardless of
  // topic expiry so offline stop/handoff commands always reach the live run.
  if (activeBoundConversations.has(state.conversationKey)) return true
  // Bound expired topics by `cutoff` so recently-expired topics still
  // recover post-expiry safety commands while ancient expired topics do not
  // re-poll forever on every reconnect.
  if (state.activationStatus === "active") {
    if (state.expiresAt === undefined) return true
    return state.expiresAt >= cutoff
  }
  const lastSeen = state.lastHumanActivityAt ?? state.createdAt ?? 0
  return lastSeen >= cutoff
}

/** What a conversation remembers of a pass that started at `now`. */
function readUntil(
  current: ConnectorConversationStateRow,
  now: number,
  complete: boolean,
  shownOnly: number
): NonNullable<ConnectorConversationStateRow["historyRead"]> {
  const before = current.historyRead
  const total = (before?.shownOnly ?? 0) + shownOnly
  return {
    ...(complete ? {} : before),
    through: complete ? Math.max(now, before?.through ?? 0) : (before?.through ?? 0),
    ...(complete ? {} : { failed: true as const }),
    ...(total > 0 ? { shownOnly: total } : {}),
  }
}

/** Backfill eligible persisted scopes after adapters reconnect (IM03, A06). */
export async function recoverActiveConversationHistory(
  bus: HistoryRecoveryBus,
  options: {
    adapterId?: string
    now?: number
    catchupMs?: number
    executionLimit?: number
  } = {}
): Promise<{ conversations: number; executed: number; historyOnly: number }> {
  const now = options.now ?? Date.now()
  const cutoff = now - (options.catchupMs ?? DEFAULT_HISTORY_CATCHUP_MS)
  const executionLimit = options.executionLimit ?? DEFAULT_HISTORY_EXECUTION_LIMIT
  const adapters = new Map(bus.listAdapters().map((adapter) => [adapter.id, adapter]))
  const [allStates, activeBindings] = await Promise.all([
    options.adapterId
      ? getDb().connectorConversationStates.where("adapterId").equals(options.adapterId).toArray()
      : getDb().connectorConversationStates.toArray(),
    getDb()
      .executionRunBindings.where("status")
      .anyOf("active", "degraded")
      .toArray()
      .catch(() => []),
  ])
  const activeBoundConversations = new Set(activeBindings.map((row) => row.conversationKey))
  const states = allStates.filter((state) =>
    isEligibleForRecovery(state, cutoff, activeBoundConversations)
  )
  let conversations = 0
  let executed = 0
  let historyOnly = 0

  const recoverScope = async (state: ConnectorConversationStateRow) => {
    const adapter = adapters.get(state.adapterId)
    if (!adapter?.fetchHistoryPage) return
    // Prefer the independent `recoveryCursor` (never overwritten by live
    // messages) and fall back to legacy `historyCursor` when absent.
    // Never skip an eligible conversation solely because `expiresAt`
    // has already been crossed by the cursor — human safety/stop commands
    // (`/goal stop`, `/mode silent`, `/handoff`, `stop`, ...) must still be
    // fetched and executed while ordinary post-expiry messages stay
    // `history_only` inside the loop below.
    let persistedCursor = state.recoveryCursor ?? state.historyCursor
    let executedForConversation = 0
    // Read back but not answered, though a live one would have been.
    let shownOnly = 0
    conversations++
    const from = persistedCursor?.afterTimestamp ?? cutoff
    try {
      const visited = new Set<string>()
      do {
        const initialAfter = persistedCursor?.afterTimestamp ?? cutoff
        const cursor = {
          kind: "timestamp" as const,
          afterTimestamp: initialAfter,
          ...(persistedCursor?.pageToken ? { pageToken: persistedCursor.pageToken } : {}),
        }
        let nextCursor: typeof cursor | undefined = cursor
        const events: NormalizedInboundEvent[] = []

        for (let pageIndex = 0; pageIndex < MAX_HISTORY_PAGES && nextCursor; pageIndex++) {
          if (nextCursor.pageToken && visited.has(nextCursor.pageToken))
            throw new Error("Repeated history cursor")
          if (nextCursor.pageToken) visited.add(nextCursor.pageToken)
          const page = await adapter.fetchHistoryPage(state.deliveryTarget, nextCursor, { max: 50 })
          events.push(
            ...page.events.filter((event) => event.conversationKey === state.conversationKey)
          )
          nextCursor =
            page.nextCursor?.kind === "timestamp"
              ? {
                  kind: "timestamp",
                  afterTimestamp: page.nextCursor.afterTimestamp ?? initialAfter,
                  ...(page.nextCursor.pageToken ? { pageToken: page.nextCursor.pageToken } : {}),
                }
              : undefined
        }

        const ordered = events.sort(
          (left, right) =>
            left.timestamp - right.timestamp || left.messageId.localeCompare(right.messageId)
        )
        let failedForConversation = 0
        let cursorFrozen = false
        let safeAdvancedTimestamp = initialAfter

        for (const event of ordered) {
          // IM03: Apply the same chat allow/blocklist transport guardrail used on
          // the live inbound path so blocked chats are never recovered.
          const gateAllowed = await gateInboundEvent(state.adapterId, event)
          if (!gateAllowed) {
            if (!cursorFrozen) {
              safeAdvancedTimestamp = Math.max(safeAdvancedTimestamp, event.timestamp)
            }
            continue
          }

          const isHumanMessage =
            (!event.kind || event.kind === "create") &&
            event.sender.kind !== "bot" &&
            event.sender.kind !== "system" &&
            event.sender.remoteUserId !== event.selfId
          const safetyCommand = isHumanMessage && isSafetyControlCommand(event.plainText)
          const parsedCommand = parseControlCommand(event.plainText)
          const isHumanCreate = isHumanMessage && parsedCommand.kind === "not-a-command"

          // Whether the topic was still open for a message is admission's to
          // say, message by message: each one it takes keeps it open for the next.
          if (
            safetyCommand ||
            (isHumanCreate && event.timestamp >= cutoff && executedForConversation < executionLimit)
          ) {
            const outcome = (await bus.dispatchBackfilledInbound(event)) ?? "executed"
            if (outcome === "skipped" && (await closedTopicTurnedAway(event))) {
              await persistHistoryOnly(event, "history_catchup_topic_expired")
              historyOnly++
            }
            if (outcome === "executed") {
              if (!safetyCommand) executedForConversation++
              executed++
              if (!cursorFrozen) {
                safeAdvancedTimestamp = Math.max(safeAdvancedTimestamp, event.timestamp)
              }
            } else if (outcome === "failed") {
              failedForConversation++
              cursorFrozen = true
            } else if (!cursorFrozen) {
              // Deduped/skipped records must NOT consume execution budget.
              safeAdvancedTimestamp = Math.max(safeAdvancedTimestamp, event.timestamp)
            }
          } else {
            const reason = !isHumanMessage
              ? "history_catchup_non_human"
              : parsedCommand.kind !== "not-a-command"
                ? "history_catchup_command_skipped"
                : event.timestamp < cutoff
                  ? "history_catchup_too_old"
                  : "history_catchup_execution_limit"
            try {
              await persistHistoryOnly(event, reason)
              historyOnly++
              if (isHumanMessage) shownOnly++
              if (!cursorFrozen) {
                safeAdvancedTimestamp = Math.max(safeAdvancedTimestamp, event.timestamp)
              }
            } catch (err) {
              failedForConversation++
              cursorFrozen = true
              await appendAudit({
                adapterId: state.adapterId,
                kind: "adapter.error",
                at: now,
                conversationKey: state.conversationKey,
                reason: "history_recovery_persist_failed",
                message: err instanceof Error ? err.message : String(err),
              }).catch(() => undefined)
            }
          }
        }

        // IM03: Never advance the cursor past a failed event or across a
        // truncated page when any event in this batch failed.
        const nextRecoveryCursor = cursorFrozen
          ? {
              afterTimestamp: safeAdvancedTimestamp,
              ...(persistedCursor?.pageToken && safeAdvancedTimestamp === initialAfter
                ? { pageToken: persistedCursor.pageToken }
                : {}),
            }
          : nextCursor?.pageToken
            ? { afterTimestamp: initialAfter, pageToken: nextCursor.pageToken }
            : { afterTimestamp: safeAdvancedTimestamp }

        const complete = !cursorFrozen && !nextRecoveryCursor.pageToken
        const db = getDb()
        const advanced = await db.transaction("rw", db.connectorConversationStates, async () => {
          const current = await db.connectorConversationStates.get(state.conversationKey)
          if (!current) return false
          const prior = current.recoveryCursor ?? current.historyCursor
          if (
            prior?.afterTimestamp !== persistedCursor?.afterTimestamp ||
            prior?.pageToken !== persistedCursor?.pageToken
          )
            return false
          await db.connectorConversationStates.update(state.conversationKey, {
            recoveryCursor: nextRecoveryCursor,
            historyCursor: {
              afterTimestamp: Math.max(
                current.historyCursor?.afterTimestamp ?? 0,
                nextRecoveryCursor.afterTimestamp
              ),
            },
            ...(complete || cursorFrozen
              ? { historyRead: readUntil(current, now, complete, shownOnly) }
              : {}),
            updatedAt: Math.max(now, current.updatedAt),
          })
          return true
        })
        if (ordered.length > 0)
          await appendAudit({
            adapterId: state.adapterId,
            kind: "adapter.history_read",
            at: now,
            conversationKey: state.conversationKey,
            fields: {
              by: "catch_up",
              from,
              to: now,
              shown: ordered.length,
              executed: executedForConversation,
              ...(shownOnly > 0 ? { shownOnly } : {}),
              ...(failedForConversation > 0 ? { failed: failedForConversation } : {}),
            },
          }).catch(() => undefined)
        if (!advanced || cursorFrozen || !nextRecoveryCursor.pageToken) return
        persistedCursor = nextRecoveryCursor
      } while (persistedCursor.pageToken)
    } catch (err) {
      // IM03: Isolate per-conversation fetch/storage failures so other
      // conversations still recover and this scope's cursor does not advance.
      await getDb()
        .connectorConversationStates.where("conversationKey")
        .equals(state.conversationKey)
        .modify((row) => {
          row.historyRead = readUntil(row, now, false, shownOnly)
        })
        .catch(() => undefined)
      await appendAudit({
        adapterId: state.adapterId,
        kind: "adapter.error",
        at: now,
        conversationKey: state.conversationKey,
        reason: "history_recovery_conversation_failed",
        message: err instanceof Error ? err.message : String(err),
      }).catch(() => undefined)
    }
  }

  const pending = states.values()
  await Promise.all(
    Array.from({ length: Math.min(4, states.length) }, async () => {
      for (const state of pending) await recoverScope(state)
    })
  )
  return { conversations, executed, historyOnly }
}
