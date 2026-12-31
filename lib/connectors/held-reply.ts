/**
 * What the conversation's owner lets an AI answer do, and holding one for them.
 *
 * Whatever started the turn (a message, a click on a card, a scheduled digest,
 * an external agent), the answer is the AI speaking in that conversation, so
 * the same setting decides about it: Silent starts no turn, Draft keeps the
 * answer for a person, Assistant sends it.
 */

import Dexie from "dexie"
import { getAdapterInstance } from "@/lib/db/adapter-instances"
import { resolveCharacterById } from "@/lib/db/characters"
import { createDraft } from "@/lib/db/connector-drafts"
import type {
  AdapterInstanceRow,
  ConnectorDraftRow,
  ConversationOverrideRow,
} from "@/lib/db/connector-types"
import { readForResolution } from "@/lib/db/conversation-overrides"
import { CONNECTION_OFF_ERROR } from "@/lib/db/outbound-jobs"
import { checkPersonalSink, type PersonalSinkContext } from "@/lib/execution/personal-sink"
import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/adapter"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"
import { resolveImEffectiveConfig } from "./effective-config"
import { sendPersonalDeliveryNotice } from "./personal-delivery"
import {
  conversationCharacterId,
  resolveBinding,
  resolveInboxSuppression,
  type InboxSuppression,
} from "./policy-resolve"

export type ReplyPermission =
  /** The answer is sent. */
  | "send"
  /** The answer is prepared and waits for a person. */
  | "hold"
  /** The AI stays out of this conversation: no turn starts and none is sent. */
  | "none"

type ReplyAxes = Pick<ReturnType<typeof resolveImEffectiveConfig>, "autonomy" | "engagement">

export function replyPermission({ autonomy, engagement }: ReplyAxes): ReplyPermission {
  if (autonomy.effective === "observe" || engagement.effective === "human") return "none"
  return autonomy.effective === "suggest" ? "hold" : "send"
}

export interface ConversationReplyPolicy {
  adapter: AdapterInstanceRow | undefined
  override: ConversationOverrideRow | undefined
  permission: ReplyPermission
  suppression: InboxSuppression
}

/**
 * The policy in force now, resolved from the rows as they are: a setting the
 * person cleared falls back to the bot's default, not to what it was before.
 * A read that fails throws: not knowing is not permission to speak.
 *
 * `characterId` is for a turn that speaks as a character of its own; otherwise
 * the one the conversation is bound to decides what mode it recommends.
 */
export async function readConversationReplyPolicy(
  adapterId: string,
  conversationKey: string,
  characterId?: string
): Promise<ConversationReplyPolicy> {
  const [adapter, override] = await Promise.all([
    getAdapterInstance(adapterId),
    readForResolution(conversationKey),
  ])
  const suppression = resolveInboxSuppression(adapter ?? {}, override)
  if (!adapter) return { adapter, override, permission: "send", suppression }
  const speakerId = characterId ?? conversationCharacterId(adapter, override)
  const character = speakerId ? await resolveCharacterById(speakerId) : undefined
  const binding = resolveBinding({
    adapter,
    character: character ?? null,
    override: override ?? null,
  })
  const config = resolveImEffectiveConfig({
    adapter,
    override: override ?? null,
    rule: null,
    system: binding,
  })
  return { adapter, override, permission: replyPermission(config), suppression }
}

export type ReplyStopReason = typeof CONVERSATION_TAKEN_OVER | typeof CONNECTION_OFF_ERROR

/** A person answers in this conversation now, and the AI's answer was not sent. */
export const CONVERSATION_TAKEN_OVER = "conversation_taken_over"

/**
 * Tell a running turn that nobody wants the rest of it: a person took the
 * conversation over, whichever setting says so (its own mode, its character,
 * the bot's default), or its connection was turned off. A conversation that
 * only wants to see answers first lets the turn finish. Returns the unsubscribe.
 *
 * It saves the rest of the turn; it does not decide. A read that fails here is
 * ignored because the answer is checked again before it leaves.
 */
export function watchReplyStop(
  adapterId: string,
  conversationKey: string,
  onStop: (reason: ReplyStopReason) => void,
  characterId?: string
): () => void {
  const subscription = Dexie.liveQuery(() =>
    readConversationReplyPolicy(adapterId, conversationKey, characterId).catch(() => undefined)
  ).subscribe({
    next: (policy) => {
      if (policy?.adapter?.enabled === false) onStop(CONNECTION_OFF_ERROR)
      else if (policy?.permission === "none") onStop(CONVERSATION_TAKEN_OVER)
    },
    error: () => undefined,
  })
  return () => subscription.unsubscribe()
}

/**
 * What approving a kept answer sends. It goes out later as a message of its
 * own: the live preview it was written into is closed by then.
 */
export function replyDraftRequest(request: OutboundRequest): OutboundRequest {
  const { streamKey: _closed, ...metadata } = request.metadata
  return { ...request, metadata }
}

/**
 * Keep one whole answer, files included, as a draft for a person. Null when the
 * conversation may not see it at all; its owner is told that instead.
 */
export async function holdReplyAsDraft(input: {
  adapter: PlatformAdapter | undefined
  conversationKey: string
  sessionId: string
  personalContext: PersonalSinkContext
  sourceMessageId?: string
  request: OutboundRequest
}): Promise<ConnectorDraftRow | null> {
  const { conversationKey, sessionId, personalContext, request } = input
  const decision = await checkPersonalSink(personalContext, { kind: "host-local" }, request, {
    kind: "connector-draft",
    conversationKey,
  })
  if (decision.outcome !== "allow") {
    await sendPersonalDeliveryNotice(input.adapter, conversationKey, request, false, {
      source: "ai-run",
      authorization: { kind: "origin-reply", inboundConversationKey: conversationKey },
    })
    return null
  }
  return createDraft({
    personalExecutionRunId: personalContext.executionRunId,
    conversationKey,
    sessionId,
    segments: request.segments,
    ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
    outboundPreview: replyDraftRequest(request),
  })
}
