/**
 * Reading a platform conversation's messages back, wherever its bot runs: on
 * this device, or on the paired Host, whose copy then syncs here.
 */

import {
  dismissMissedMessages,
  loadEarlierMessages,
  loadMissedMessages,
  readConversationHistoryState,
  type ConversationHistoryState,
  type HistoryLoadOutcome,
  type HistoryScope,
} from "@/lib/connectors/history-load"
import { transport } from "@/lib/tauri/transport-instance"
import {
  INBOX_WRITE_COMMANDS,
  resolveInboxWriteAvailability,
  resolveInboxWriteRoute,
} from "./route"

export type { ConversationHistoryState, HistoryLoadOutcome } from "@/lib/connectors/history-load"

/** `earlier`: before the oldest message shown. `missed`: sent while the bot was offline. */
export type HistoryStretch = "earlier" | "missed"

type Scope = Omit<HistoryScope, "until">

/** Whether anything that can ask the platform is within reach. */
export function canAskForHistory(): boolean {
  return resolveInboxWriteAvailability(INBOX_WRITE_COMMANDS.history).state === "available"
}

export async function loadConversationHistory(
  scope: Scope,
  stretch: HistoryStretch,
  resume?: string
): Promise<HistoryLoadOutcome> {
  if (!canAskForHistory()) return { status: "unavailable", reason: "not_running" }
  try {
    if (resolveInboxWriteRoute() === "remote")
      return await transport.call<HistoryLoadOutcome>(
        INBOX_WRITE_COMMANDS.history,
        { ...scope, action: stretch, ...(resume ? { resume } : {}) },
        { idempotencyKey: crypto.randomUUID() }
      )
    return stretch === "earlier"
      ? await loadEarlierMessages(scope, resume)
      : await loadMissedMessages(scope)
  } catch {
    return { status: "failed" }
  }
}

/** Stop pointing at messages that may be missing here. */
export async function dismissMissedHistory(scope: Scope): Promise<void> {
  if (resolveInboxWriteRoute() === "remote") {
    await transport.call(
      INBOX_WRITE_COMMANDS.history,
      { ...scope, action: "dismiss" },
      { idempotencyKey: crypto.randomUUID() }
    )
    return
  }
  await dismissMissedMessages(scope)
}

/** What this conversation may be missing. Follows the database when read in a live query here. */
export async function readHistoryState(
  scope: Pick<HistoryScope, "conversationKey" | "adapterId">
): Promise<ConversationHistoryState | null> {
  if (resolveInboxWriteRoute() === "remote") {
    const { state } = await transport.call<{ state: ConversationHistoryState | null }>(
      "connector_history_get",
      scope
    )
    return state
  }
  return readConversationHistoryState(scope)
}
