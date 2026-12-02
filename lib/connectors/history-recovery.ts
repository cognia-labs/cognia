import type { PlatformAdapter } from "@/types/connectors/adapter"
import type { NormalizedInboundEvent } from "@/types/connectors/event"
import { getDb } from "@/lib/db/schema"
import {
  ensureConnectorInboundJob,
  markConnectorInboundJobHistoryOnly,
} from "@/lib/db/connector-inbound-jobs"
import { findSessionByConversationKey, insertInboundMessage } from "./runtime"
import { appendAudit } from "./audit"
import { parseControlCommand } from "./commands/parse"

export const DEFAULT_HISTORY_CATCHUP_MS = 24 * 60 * 60 * 1_000
export const DEFAULT_HISTORY_EXECUTION_LIMIT = 100
const MAX_HISTORY_PAGES = 20

export interface HistoryRecoveryBus {
  listAdapters(): PlatformAdapter[]
  dispatchBackfilledInbound(event: NormalizedInboundEvent): Promise<void>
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

/** Backfill every active persisted scope after adapters reconnect. */
export async function recoverActiveConversationHistory(
  bus: HistoryRecoveryBus,
  options: { now?: number; catchupMs?: number; executionLimit?: number } = {}
): Promise<{ conversations: number; executed: number; historyOnly: number }> {
  const now = options.now ?? Date.now()
  const cutoff = now - (options.catchupMs ?? DEFAULT_HISTORY_CATCHUP_MS)
  const executionLimit = options.executionLimit ?? DEFAULT_HISTORY_EXECUTION_LIMIT
  const adapters = new Map(bus.listAdapters().map((adapter) => [adapter.id, adapter]))
  const states = await getDb()
    .connectorConversationStates.where("activationStatus")
    .equals("active")
    .toArray()
  let conversations = 0
  let executed = 0
  let historyOnly = 0

  for (const state of states) {
    const adapter = adapters.get(state.adapterId)
    if (!adapter?.fetchHistoryPage) continue
    const initialAfter = state.historyCursor?.afterTimestamp ?? cutoff
    // W04: Only skip an expired topic if the persisted cursor already reached
    // or passed `expiresAt`. If it expired DURING the outage, still backfill
    // pre-expiry messages and any human safety/stop commands.
    if (
      state.expiresAt !== undefined &&
      state.expiresAt <= now &&
      state.historyCursor?.afterTimestamp !== undefined &&
      state.historyCursor.afterTimestamp >= state.expiresAt
    ) {
      continue
    }
    conversations++
    const cursor = {
      kind: "timestamp" as const,
      afterTimestamp: initialAfter,
      ...(state.historyCursor?.pageToken ? { pageToken: state.historyCursor.pageToken } : {}),
    }
    let nextCursor: typeof cursor | undefined = cursor
    const events: NormalizedInboundEvent[] = []

    for (let pageIndex = 0; pageIndex < MAX_HISTORY_PAGES && nextCursor; pageIndex++) {
      const page = await adapter.fetchHistoryPage(state.deliveryTarget, nextCursor, { max: 50 })
      events.push(...page.events.filter((event) => event.conversationKey === state.conversationKey))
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
    for (const event of ordered) {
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
        await bus.dispatchBackfilledInbound(event)
        executed++
      } else if (
        isHumanCreate &&
        withinTopicLifetime &&
        event.timestamp >= cutoff &&
        executedForConversation < executionLimit
      ) {
        await bus.dispatchBackfilledInbound(event)
        executedForConversation++
        executed++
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
        await persistHistoryOnly(event, reason)
        historyOnly++
      }
    }

    const maxTimestamp = ordered.reduce(
      (highest, event) => Math.max(highest, event.timestamp),
      initialAfter
    )
    await getDb().connectorConversationStates.update(state.conversationKey, {
      historyCursor: nextCursor?.pageToken
        ? { afterTimestamp: initialAfter, pageToken: nextCursor.pageToken }
        : { afterTimestamp: maxTimestamp },
      updatedAt: now,
    })
    await appendAudit({
      adapterId: state.adapterId,
      kind: "inbound.received",
      reason: "history_recovered",
      at: now,
      conversationKey: state.conversationKey,
      fields: { fetched: ordered.length, executed: executedForConversation },
    }).catch(() => undefined)
  }

  return { conversations, executed, historyOnly }
}
