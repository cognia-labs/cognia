/**
 * What a paired page sends along with an external agent's turn so that the
 * Host can keep the turn in its own copy of the conversation.
 *
 * The page writes the question and the reply into its own database, and no
 * other device reads that one. The Host runs the agent and sees the whole
 * reply, also when the page closes before the end, so with this record it
 * stores both (`run-transcript.ts`) and tells the agent what that agent has not
 * seen of the conversation. The page then sends the question alone. A Host without
 * `external_agent_run_turn_record` gets none, and the turn stays with the page.
 */
import type { UIMessage } from "ai"
import type { HostStateMessageBranch } from "@cognia/agent-config-types/host-state"

import { hostConfigCatalogMountIsLocal } from "../../config/host-config-mount"
import { hostSupportsRunRecords } from "./remote-host-configs"

/** A stored message as it travels: its media inline, its time in `metadata.createdAt`. */
export type RunRecordMessage = Pick<UIMessage, "id" | "role" | "parts" | "metadata">

export interface RunRecordReply {
  /** The id the page shows the reply under. */
  messageId: string
  /** What the page knows about the reply before it exists; its `run` names the agent and the model. */
  metadata: Record<string, unknown>
}

export interface RunRecord {
  /** Messages the Host may lack, oldest first. It stores the ones it does lack. */
  messages: RunRecordMessage[]
  /** The message this turn answers. */
  questionId: string
  /** The turn replaces an earlier one, which stays as a variant. */
  branch?: HostStateMessageBranch
  /** The variant shown per branch group: the thread the question continues. */
  activeBranches?: Record<string, string>
  reply: RunRecordReply
}

export interface PreparedRunRecord {
  record: RunRecord
  /**
   * The Host held nothing of the conversation and gets all of it with this
   * turn, so once it has taken the turn its copy is the one to read.
   */
  wholeHistory: boolean
}

/**
 * The most a record may add to a turn. The Host takes 16 MiB per request, and
 * the prompt, the system prompt and the envelope need room in it too.
 */
export const RUN_RECORD_MAX_BYTES = 12 * 1024 * 1024

/** Only the fields the Host's closed schema takes. */
export function toRunRecordMessage(message: RunRecordMessage): RunRecordMessage {
  const { id, role, parts, metadata } = message
  return { id, role, parts, ...(metadata ? { metadata } : {}) }
}

/** Whether the active Host is another machine that stores the turns it runs. */
export function hostKeepsRunRecords(): boolean {
  // A configuration mounted in this process is this database's own Host.
  return !hostConfigCatalogMountIsLocal() && hostSupportsRunRecords()
}

/**
 * The messages the Host may lack before this turn: every one when it holds
 * nothing of the conversation, else the question and the user messages right
 * before it, whose own turns ended without a reply.
 */
function messagesToSend(
  rows: readonly UIMessage[],
  questionId: string,
  wholeHistory: boolean
): readonly UIMessage[] {
  if (wholeHistory) return rows
  const end = rows.findIndex((row) => row.id === questionId)
  let start = end
  while (start > 0 && rows[start - 1].role === "user") start -= 1
  return rows.slice(start, end + 1)
}

/**
 * Build the record of a turn whose question is already in this page's
 * database, or `null` when the turn has to stay with the page: the Host does
 * not store turns, or the messages do not fit into one request.
 */
export async function prepareRunRecord(input: {
  chatSessionId: string
  questionId: string
  branch?: HostStateMessageBranch
  activeBranches?: Record<string, string>
  reply: RunRecordReply
}): Promise<PreparedRunRecord | null> {
  if (!hostKeepsRunRecords()) return null
  const [{ listMessages }, { materializeMessageMedia }, { hydrateSessionHistory }, { transport }] =
    await Promise.all([
      import("@/lib/db/messages"),
      import("@/lib/chat/media/normalize-message-media"),
      import("@/lib/sync/session-history"),
      import("@/lib/tauri/transport-instance"),
    ])
  const { mode } = await hydrateSessionHistory(transport, input.chatSessionId)
  const wholeHistory = mode === "local"
  const rows = await listMessages(input.chatSessionId)
  const messages = await Promise.all(
    messagesToSend(rows, input.questionId, wholeHistory).map((row) =>
      // An old picture this page lost too is no reason to keep the turn from the Host.
      materializeMessageMedia(row).catch(() => row)
    )
  )
  const picks = input.activeBranches ?? {}
  const record: RunRecord = {
    messages: messages.map(toRunRecordMessage),
    questionId: input.questionId,
    ...(input.branch ? { branch: input.branch } : {}),
    ...(Object.keys(picks).length > 0 ? { activeBranches: picks } : {}),
    reply: input.reply,
  }
  return new Blob([JSON.stringify(record)]).size > RUN_RECORD_MAX_BYTES
    ? null
    : { record, wholeHistory }
}
