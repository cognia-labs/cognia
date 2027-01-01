/**
 * Share a private conversation from now on (ADR-0241).
 *
 * The private conversation and its history stay where they are: nothing of
 * them is uploaded. A new, empty shared session is created and becomes the
 * place the conversation continues with others. The only thing that crosses is
 * the background the owner chose to write (usually an edited draft from the
 * summarize-then-branch summary), posted as the owner's first message so
 * every executor rebuilds the same context from the shared log.
 *
 * The shared session's local projection records the private conversation as
 * its `parentSessionId`, so the existing branch lineage chips link the two.
 * That link lives only on this device: other members never learn the private
 * conversation exists.
 */

import type {
  ChatSession,
  ChatSharingAttempt,
  SessionEvent,
  SharedSession,
} from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import type { CollabClient } from "./client"
import { assertSharedChatClientEnabled } from "./shared-chat-feature"
import { syncSharedSession } from "./shared-chat-sync"
import { SharedChatTeamSessionUnsupportedError } from "./shared-import-batch"
import { projectSharedDerivedText } from "./shared-personal-projection"
import { discardSharingAttempt, writeSharingAttempt } from "./shared-sharing-attempt"

type ShareFromNowClient = { readonly baseUrl?: string } & Pick<
  CollabClient,
  | "createSharedSession"
  | "appendSessionEvent"
  | "getSharedSession"
  | "deleteSharedSession"
  | "listSessionMembers"
  | "listSessionEvents"
>

export interface ShareFromNowInput {
  localSessionId: string
  orgId: string
  workspaceId: string
  /** What the owner wrote as background. Empty posts nothing. */
  background?: string
  /** Put above a posted background, in the owner's language. */
  backgroundHeading: string
  /** Host-held summary producer, retained when its draft is edited. */
  backgroundRunId?: string
}

export interface ShareFromNowResult {
  session: SharedSession
  /** The shared session's local projection, to open next. */
  localSessionId: string
}

type FromNowAttempt = Extract<ChatSharingAttempt, { kind: "from-now" }>

async function readPrivateSource(localSessionId: string): Promise<ChatSession> {
  const session = await getDb().sessions.get(localSessionId)
  if (!session) throw new Error(`Local session ${localSessionId} does not exist`)
  if (session.collaboration) throw new Error("Session is already shared")
  if (session.kind === "team") throw new SharedChatTeamSessionUnsupportedError()
  return session
}

/** The unfinished share this one goes on with, or null for a new one. */
function unfinishedAttempt(
  session: ChatSession,
  input: ShareFromNowInput,
  endpoint: string | undefined
): FromNowAttempt | null {
  const attempt = session.sharingAttempt
  return attempt?.kind === "from-now" &&
    attempt.orgId === input.orgId &&
    attempt.workspaceId === input.workspaceId &&
    (attempt.endpoint ?? "") === (endpoint ?? "")
    ? attempt
    : null
}

export async function shareConversationFromNow(
  client: ShareFromNowClient,
  input: ShareFromNowInput
): Promise<ShareFromNowResult> {
  assertSharedChatClientEnabled()
  const db = getDb()
  const assertSameAccount = () => {
    if (getDb() !== db) throw new DOMException("Shared conversation cancelled", "AbortError")
  }
  const { orgId, workspaceId } = input
  const source = await readPrivateSource(input.localSessionId)
  const unfinished = unfinishedAttempt(source, input, client.baseUrl)
  if (source.sharingAttempt && !unfinished) {
    await discardSharingAttempt(client, source.id, source.sharingAttempt)
    assertSameAccount()
  }
  const background = input.background?.trim() || undefined
  const { backgroundRunId } = input
  const attempt: FromNowAttempt = {
    kind: "from-now",
    operation: unfinished?.operation ?? `chat-share-from-now:${source.id}:${crypto.randomUUID()}`,
    ...(client.baseUrl ? { endpoint: client.baseUrl } : {}),
    orgId,
    workspaceId,
    ...(unfinished?.sharedSessionId ? { sharedSessionId: unfinished.sharedSessionId } : {}),
    ...(background ? { background } : {}),
    ...(background && backgroundRunId ? { backgroundRunId } : {}),
  }
  await writeSharingAttempt(source.id, attempt)

  const created = await client.createSharedSession(orgId, workspaceId, {
    title: await projectSharedDerivedText(source.title, source.id, undefined, {
      kind: "shared-title",
      orgId,
      workspaceId,
    }),
    importing: false,
    operationId: `${attempt.operation}:create`,
  })
  assertSameAccount()
  if (created.status !== "active") {
    // An archived or deleted room takes nothing: the next try makes another.
    await writeSharingAttempt(source.id, null)
    throw new Error("The server did not open the shared conversation")
  }
  if (created.orgId !== orgId || created.workspaceId !== workspaceId)
    throw new Error("The server answered with a conversation of another workspace")
  await writeSharingAttempt(source.id, { ...attempt, sharedSessionId: created.id })

  const posted = background
    ? await projectSharedDerivedText(
        `${input.backgroundHeading}\n\n${background}`,
        source.id,
        backgroundRunId,
        { kind: "shared-background", sharedSessionId: created.id }
      )
    : null
  const held = unfinished
    ? await readPostedBackground(client, orgId, created.id, attempt.operation)
    : NO_BACKGROUND
  assertSameAccount()
  await settleBackground(client, orgId, created.id, attempt.operation, held, posted)
  assertSameAccount()

  const synced = await syncSharedSession(client, orgId, created.id)
  assertSameAccount()
  await db.transaction("rw", db.sessions, async () => {
    await db.sessions.update(synced.localSessionId, { parentSessionId: source.id })
    await writeSharingAttempt(source.id, null)
  })
  return { session: synced.session, localSessionId: synced.localSessionId }
}

/** The background an unfinished share already posted. */
interface PostedBackground {
  messageId: string | null
  text: string | null
  /** Sequence of the event that last touched it; names the next change once. */
  sequence: number
}

const NO_BACKGROUND: PostedBackground = { messageId: null, text: null, sequence: 0 }

const backgroundPrefix = (operation: string) => `${operation}:background:`

/** Read what the room holds of this attempt's background, after any of its changes. */
async function readPostedBackground(
  client: ShareFromNowClient,
  orgId: string,
  sharedSessionId: string,
  operation: string
): Promise<PostedBackground> {
  let posted = NO_BACKGROUND
  let cursor = 0
  for (;;) {
    const page: SessionEvent[] = await client.listSessionEvents(orgId, sharedSessionId, cursor)
    for (const event of page) {
      cursor = event.sequence
      if (!event.operationId.startsWith(backgroundPrefix(operation))) continue
      const { messageId, parts } = event.payload as { messageId?: string; parts?: unknown[] }
      const text = (parts?.[0] as { text?: string } | undefined)?.text ?? null
      posted =
        event.kind === "message.redacted"
          ? { messageId: null, text: null, sequence: event.sequence }
          : { messageId: messageId ?? posted.messageId, text, sequence: event.sequence }
    }
    if (page.length < 200) return posted
  }
}

/**
 * Make the owner's first message say what they confirmed: post it, correct what
 * an interrupted try posted, or take it back. The same text is never posted twice.
 */
async function settleBackground(
  client: ShareFromNowClient,
  orgId: string,
  sharedSessionId: string,
  operation: string,
  held: PostedBackground,
  text: string | null
): Promise<void> {
  if (held.text === text) return
  const operationId = `${backgroundPrefix(operation)}${held.sequence}`
  const parts = text === null ? [] : [{ type: "text", text }]
  await client.appendSessionEvent(
    orgId,
    sharedSessionId,
    held.messageId === null
      ? // Timed by the server: a repeat after a lost answer is the same message.
        {
          kind: "message.created",
          operationId,
          payload: { messageId: operationId, role: "user", parts },
        }
      : text === null
        ? {
            kind: "message.redacted",
            operationId,
            payload: { targetMessageId: held.messageId },
          }
        : {
            kind: "message.corrected",
            operationId,
            payload: { targetMessageId: held.messageId, parts },
          }
  )
}
