import type { PlatformAdapter } from "@/types/connectors/adapter"
import type { NormalizedInboundEvent } from "@/types/connectors/event"
import type { ConnectorConversationStateRow } from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"
import {
  ensureConnectorInboundJob,
  markConnectorInboundJobHistoryOnly,
} from "@/lib/db/connector-inbound-jobs"
import { findSessionByConversationKey, insertInboundMessage } from "./runtime"
import { appendAudit } from "./audit"
import { gateInboundEvent } from "./at-gate"
import { parseControlCommand } from "./commands/parse"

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
    .messages.where("sessionId")
    .equals(session.id)
    .filter((message) => message.platformMessageId === event.messageId)
    .first()
  if (!duplicate) await insertInboundMessage(event, session.id, event.timestamp)
}

const SAFETY_GOAL_SUBCOMMANDS = new Set(["stop", "pause", "cancel", "clear", "off"])
const SAFETY_MODE_SUBCOMMANDS = new Set(["silent", "manual", "draft", "off", "observe"])
const SAFETY_AUTOMATION_SUBCOMMANDS = new Set(["pause", "cancel", "stop", "off"])
const SAFETY_AGENT_SUBCOMMANDS = new Set(["off", "stop", "close"])
const SAFETY_TARGET_OFF_SUBCOMMANDS = new Set(["off", "stop"])
const BARE_STOP_RE = /^\/?(stop|cancel|停止|取消)$/i

/**
 * W04: Safety and lifecycle stop/pause/mute/handoff commands sent by a human
 * during an outage must NEVER be downgraded to `history_only` by the catch-up
 * age cutoff, execution cap, or topic expiry.
 */
function isSafetyControlCommand(plainText: string): boolean {
  const trimmed = plainText.trim()
  if (!trimmed) return false
  if (BARE_STOP_RE.test(trimmed)) return true
  const parsed = parseControlCommand(trimmed)
  if (parsed.kind === "unknown") {
    return parsed.name === "stop" || parsed.name === "cancel"
  }
  if (parsed.kind !== "known") return false
  const head = parsed.arg.split(/\s+/)[0]?.toLowerCase() ?? ""
  switch (parsed.name) {
    case "goal":
      return SAFETY_GOAL_SUBCOMMANDS.has(head)
    case "mode":
      return SAFETY_MODE_SUBCOMMANDS.has(head)
    case "automation":
      return SAFETY_AUTOMATION_SUBCOMMANDS.has(head)
    case "agent":
      return SAFETY_AGENT_SUBCOMMANDS.has(head)
    case "team":
    case "workflow":
      return SAFETY_TARGET_OFF_SUBCOMMANDS.has(head)
    case "handoff":
      return true
    default:
      return false
  }
}

function isEligibleForRecovery(
  state: ConnectorConversationStateRow,
  cutoff: number,
  activeBoundConversations: ReadonlySet<string>
): boolean {
  if (!state.deliveryTarget) return false
  // A06: Private chats are always eligible.
  if (state.deliveryTarget.address?.scopeKind === "private") return true
  // Conversations carrying an active run binding stay eligible regardless of
  // topic expiry so offline stop/handoff commands always reach the live run.
  if (activeBoundConversations.has(state.conversationKey)) return true
  // ADV10: Bound expired topics by `cutoff` so recently-expired topics still
  // recover post-expiry safety commands while ancient expired topics do not
  // re-poll forever on every reconnect.
  if (state.activationStatus === "active") {
    if (state.expiresAt === undefined) return true
    return state.expiresAt >= cutoff
  }
  const lastSeen = state.lastHumanActivityAt ?? state.createdAt ?? 0
  return lastSeen >= cutoff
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
      .executionRunBindings.filter((row) => row.status === "active" || row.status === "degraded")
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

  for (const state of states) {
    const adapter = adapters.get(state.adapterId)
    if (!adapter?.fetchHistoryPage) continue
    // A06: Prefer the independent `recoveryCursor` (never overwritten by live
    // messages) and fall back to legacy `historyCursor` when absent.
    // ADV10: Never skip an eligible conversation solely because `expiresAt`
    // has already been crossed by the cursor — human safety/stop commands
    // (`/goal stop`, `/mode silent`, `/handoff`, `stop`, ...) must still be
    // fetched and executed while ordinary post-expiry messages stay
    // `history_only` inside the loop below.
    const persistedCursor = state.recoveryCursor ?? state.historyCursor
    const initialAfter = persistedCursor?.afterTimestamp ?? cutoff
    conversations++
    try {
      const cursor = {
        kind: "timestamp" as const,
        afterTimestamp: initialAfter,
        ...(persistedCursor?.pageToken ? { pageToken: persistedCursor.pageToken } : {}),
      }
      let nextCursor: typeof cursor | undefined = cursor
      const events: NormalizedInboundEvent[] = []

      for (let pageIndex = 0; pageIndex < MAX_HISTORY_PAGES && nextCursor; pageIndex++) {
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
      let executedForConversation = 0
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
        const withinTopicLifetime =
          state.expiresAt === undefined || event.timestamp <= state.expiresAt

        if (safetyCommand) {
          // W04: Human safety/stop commands bypass cutoff, executionLimit, and
          // topic expiry so offline `/goal stop`, `/mode silent`, etc. take effect.
          const outcome = (await bus.dispatchBackfilledInbound(event)) ?? "executed"
          if (outcome === "executed") {
            executed++
            if (!cursorFrozen) {
              safeAdvancedTimestamp = Math.max(safeAdvancedTimestamp, event.timestamp)
            }
          } else if (outcome === "failed") {
            failedForConversation++
            cursorFrozen = true
          } else if (!cursorFrozen) {
            safeAdvancedTimestamp = Math.max(safeAdvancedTimestamp, event.timestamp)
          }
        } else if (
          isHumanCreate &&
          withinTopicLifetime &&
          event.timestamp >= cutoff &&
          executedForConversation < executionLimit
        ) {
          const outcome = (await bus.dispatchBackfilledInbound(event)) ?? "executed"
          if (outcome === "executed") {
            executedForConversation++
            executed++
            if (!cursorFrozen) {
              safeAdvancedTimestamp = Math.max(safeAdvancedTimestamp, event.timestamp)
            }
          } else if (outcome === "failed") {
            failedForConversation++
            cursorFrozen = true
          } else if (!cursorFrozen) {
            // A06: deduped/skipped records must NOT consume execution budget.
            safeAdvancedTimestamp = Math.max(safeAdvancedTimestamp, event.timestamp)
          }
        } else {
          const reason = !isHumanMessage
            ? "history_catchup_non_human"
            : parsedCommand.kind !== "not-a-command"
              ? "history_catchup_command_skipped"
              : !withinTopicLifetime
                ? "history_catchup_topic_expired"
                : event.timestamp < cutoff
                  ? "history_catchup_too_old"
                  : "history_catchup_execution_limit"
          try {
            await persistHistoryOnly(event, reason)
            historyOnly++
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

      const liveWatermark = Math.max(
        state.historyCursor?.afterTimestamp ?? 0,
        nextRecoveryCursor.afterTimestamp ?? 0
      )
      await getDb().connectorConversationStates.update(state.conversationKey, {
        recoveryCursor: nextRecoveryCursor,
        historyCursor: nextRecoveryCursor.pageToken
          ? { afterTimestamp: initialAfter, pageToken: nextRecoveryCursor.pageToken }
          : { afterTimestamp: liveWatermark },
        updatedAt: now,
      })
      await appendAudit({
        adapterId: state.adapterId,
        kind: "inbound.received",
        reason: "history_recovered",
        at: now,
        conversationKey: state.conversationKey,
        fields: {
          fetched: ordered.length,
          executed: executedForConversation,
          ...(failedForConversation > 0 ? { failed: failedForConversation } : {}),
        },
      }).catch(() => undefined)
    } catch (err) {
      // IM03: Isolate per-conversation fetch/storage failures so other
      // conversations still recover and this scope's cursor does not advance.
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

  return { conversations, executed, historyOnly }
}
