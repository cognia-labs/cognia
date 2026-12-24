/**
 * What the conversation's owner lets an AI answer do, and holding one for them.
 *
 * Whatever started the turn (a message, a click on a card, a scheduled digest,
 * an external agent), the answer is the AI speaking in that conversation, so
 * the same setting decides about it: Silent starts no turn, Draft keeps the
 * answer for a person, Assistant sends it.
 */

import { getAdapterInstance } from "@/lib/db/adapter-instances"
import { createDraft } from "@/lib/db/connector-drafts"
import type {
  AdapterInstanceRow,
  ConnectorDraftRow,
  ConversationOverrideRow,
} from "@/lib/db/connector-types"
import { readForResolution } from "@/lib/db/conversation-overrides"
import { checkPersonalSink, type PersonalSinkContext } from "@/lib/execution/personal-sink"
import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/adapter"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"
import type { Character } from "@cognia/agent-config-types"
import { resolveImEffectiveConfig } from "./effective-config"
import { sendPersonalDeliveryNotice } from "./personal-delivery"
import { resolveBinding, resolveInboxSuppression, type InboxSuppression } from "./policy-resolve"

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
 * The policy in force now, for a turn that has no inbound message to resolve
 * it from. A read that fails throws: not knowing is not permission to speak.
 */
export async function readConversationReplyPolicy(
  adapterId: string,
  conversationKey: string,
  character: Character | undefined
): Promise<ConversationReplyPolicy> {
  const [adapter, override] = await Promise.all([
    getAdapterInstance(adapterId),
    readForResolution(conversationKey),
  ])
  const suppression = resolveInboxSuppression(adapter ?? {}, override)
  if (!adapter) return { adapter, override, permission: "send", suppression }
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
  /** Approving the draft sends exactly this request. */
  request: OutboundRequest
}): Promise<ConnectorDraftRow | null> {
  const { conversationKey, sessionId, personalContext, request } = input
  const decision = await checkPersonalSink(personalContext, { kind: "host-local" }, request, {
    kind: "connector-draft",
    conversationKey,
  })
  if (decision.outcome !== "allow") {
    await sendPersonalDeliveryNotice(input.adapter, conversationKey, request, false)
    return null
  }
  return createDraft({
    personalExecutionRunId: personalContext.executionRunId,
    conversationKey,
    sessionId,
    segments: request.segments,
    ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
    outboundPreview: request,
  })
}
