/**
 * The exact messages a private conversation would hand to a shared room.
 *
 * One batch feeds the confirmation (counts, what stays behind, which other
 * conversations are quoted) and the conversion. Its digest names the messages
 * in order and the workspace they go to, so what the owner confirmed and what
 * is sent can be compared, and a retry can tell the same import from another.
 */

import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import { pickChatContinuationMetadata } from "@/lib/chat/continuation"
import { pickReferenceMetadata } from "@/lib/chat/mentions/read"
import { assertSessionWritable } from "@/lib/chat/session-write-guard"
import { sha256Hex } from "@/lib/data/crypto"
import { getDb } from "@/lib/db/schema"
import { getExecutionBroker } from "@/lib/execution/broker"
import { personalMarkContextForSession } from "@/lib/execution/personal-marks"
import { readHostPersonContext } from "@/lib/execution/personal-sink"
import { resolveAuthoritativeSessionMessages } from "@/lib/export/resolve-session-messages"
import { projectSharedPersonalMessages } from "./shared-personal-projection"

/**
 * A character-team room cannot be converted, yet.
 *
 * Conversion leaves `kind: "team"` and `teamId` on the local row and adds
 * `collaboration` beside them, which makes the session two things at once:
 * `desktop-chat-workspace` still routes its sends to `useTeamChat`, which
 * writes messages straight to Dexie, while `shared-chat-sync` pulls the
 * server's events into the same list. Nothing reconciles the two, so the local
 * members keep answering and no one else in the shared session ever sees it.
 *
 * Failing here is the honest outcome until a shared session can carry a team
 * (which needs `shared-run-coordinator` to accept that one turn produces N
 * agent messages rather than one). Silently half-working is worse than a
 * refusal that says what is missing.
 */
export class SharedChatTeamSessionUnsupportedError extends Error {
  constructor() {
    super("A team conversation cannot be shared yet")
    this.name = "SharedChatTeamSessionUnsupportedError"
  }
}

/** A turn is writing into the conversation, and would go on privately once it is shared. */
export class SharedImportTurnRunningError extends Error {
  constructor() {
    super("The conversation has a turn running")
    this.name = "SharedImportTurnRunningError"
  }
}

export function assertNoTurnRunning(localSessionId: string): void {
  if (getExecutionBroker().hasActiveSession(localSessionId))
    throw new SharedImportTurnRunningError()
}

export interface SharedImportTarget {
  localSessionId: string
  orgId: string
  workspaceId: string
}

export interface SharedImportBatch extends SharedImportTarget {
  readonly endpoint?: string
  /** Names the messages below, in order, and the target. */
  readonly digest: string
  readonly session: ChatSession
  /** Whether the messages were read from this device or from its paired Host. */
  readonly origin: "host" | "local"
  /** The conversation's own rows, in order. */
  readonly source: readonly StoredMessage[]
  /** The same rows as they are sent: personal content is replaced by a note. */
  readonly messages: readonly StoredMessage[]
  /** Rows of `messages` that carry only that note. */
  readonly withheldMessageIds: readonly string[]
  /** Messages their author recalled. They are not sent. */
  readonly recalledCount: number
  readonly attachmentCount: number
}

export function isRecalledMessage(message: Pick<StoredMessage, "metadata">): boolean {
  return (message.metadata as { deletedAt?: unknown } | undefined)?.deletedAt !== undefined
}

/**
 * The part of a row's metadata a shared message carries: the citations its send
 * recorded, so a converted transcript's backlinks survive, and its continuation.
 */
export function sharedImportMetadata(
  message: Pick<StoredMessage, "metadata">
): Record<string, unknown> | undefined {
  const references = pickReferenceMetadata(message.metadata)
  const continuation = pickChatContinuationMetadata(message.metadata)
  return references || continuation ? { ...references, ...continuation } : undefined
}

/** Replace personal content, for a room whose later readers are not known. */
export async function withholdForSharedImport(
  session: ChatSession,
  messages: readonly StoredMessage[]
): Promise<{ messages: StoredMessage[]; withheldMessageIds: string[] }> {
  const [host, markContext] = await Promise.all([
    readHostPersonContext(),
    personalMarkContextForSession(getDb(), session),
  ])
  return projectSharedPersonalMessages(messages, [], host, { session, ...markContext })
}

/**
 * Read the conversation as its owner would share it now: from the paired Host
 * when that holds the history, since this device may have cached only its tail.
 */
export async function prepareSharedImportBatch(
  client: { readonly baseUrl?: string },
  target: SharedImportTarget
): Promise<SharedImportBatch> {
  const { localSessionId, orgId, workspaceId } = target
  const db = getDb()
  const row = await db.sessions.get(localSessionId)
  if (!row) throw new Error(`Local session ${localSessionId} does not exist`)
  assertSessionWritable(row, "metadata")
  if (row.collaboration) throw new Error("Session is already shared")
  if (row.kind === "team") throw new SharedChatTeamSessionUnsupportedError()
  assertNoTurnRunning(localSessionId)

  const resolved = await resolveAuthoritativeSessionMessages(row, { database: db })
  const source = resolved.messages.filter((message) => !isRecalledMessage(message))
  const { messages, withheldMessageIds } = await withholdForSharedImport(resolved.session, source)
  if (getDb() !== db) throw new DOMException("Shared conversion cancelled", "AbortError")
  const endpoint = client.baseUrl
  return {
    localSessionId,
    orgId,
    workspaceId,
    ...(endpoint ? { endpoint } : {}),
    digest: await sha256Hex(
      JSON.stringify([
        endpoint ?? "",
        orgId,
        workspaceId,
        messages.map((message) => [
          message.id,
          message.role,
          message.senderId ?? null,
          message.createdAt,
          message.parts,
          sharedImportMetadata(message) ?? null,
        ]),
      ])
    ),
    session: resolved.session,
    origin: resolved.source,
    source,
    messages,
    withheldMessageIds,
    recalledCount: resolved.messages.length - source.length,
    attachmentCount: messages.reduce(
      (count, message) => count + message.parts.filter((part) => part.type === "file").length,
      0
    ),
  }
}
