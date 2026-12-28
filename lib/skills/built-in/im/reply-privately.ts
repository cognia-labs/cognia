/**
 * `im.reply_privately` — governed group-to-sender private reply (QQ-03).
 *
 * Allows an operator-authorized agent turn in a group conversation to reply
 * privately to the original message sender (e.g., QQ Official's group-to-C2C
 * passive reply sharing the group `msg_id` 60-minute window and quota, or any
 * platform that already holds a captured private conversation for the sender).
 *
 * Platform-neutral: delegates cross-scene target synthesis to the running
 * adapter's optional `buildGroupPrivateReplyTarget`, scans content through
 * `hasNoLeakingPiiDeep`, and routes every delivery through `enqueueAuthorized`
 * (ADR-0239).
 *
 * The recipient is always the sender of the anchoring group message: the
 * adapter hook enforces it for its platform, and the captured-private-chat
 * fallback resolves the sender from the captured inbound message and refuses
 * anyone else. A connector-bound run may only reply out of its own group.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import { z } from "zod"
import { registerBuiltInSkill } from "../registry"
import type { BuiltInSkill, BuiltInSkillContext } from "../types"
import { resolveBuiltInSkillRunScope } from "../context"
import { buildConfirmSurface } from "../_shared/confirm-surface"
import { previewText, skillDeliveryAuthorization } from "./_helpers"
import { findSessionByConversationKey } from "@/lib/connectors/session-bindings"
import { getConnectorConversationState } from "@/lib/db/connector-conversation-state"
import { getDb } from "@/lib/db/schema"
import {
  buildConversationKey,
  parseConversationKey,
  type ConversationDeliveryTarget,
  type ConversationReference,
} from "@cognia/plugin-contract/types/connectors/event"

const schema = z
  .object({
    groupConversationKey: z
      .string()
      .min(1)
      .describe("Source group conversation key (platform:adapterId:groupId)."),
    message: z
      .string()
      .trim()
      .min(1)
      .max(16_384)
      .describe("Private message text to send to the original group sender."),
    recipientUserId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Optional explicit sender userId/openid. When supplied, it must match the group message sender."
      ),
    sourceMessageId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Optional group message id to anchor passive reply context; defaults to the latest captured group message."
      ),
  })
  .strict()

type Args = z.infer<typeof schema>

interface ResolvedPrivateReplyTarget {
  adapterId: string
  conversationKey: string
  conversationRef: ConversationReference
  deliveryTarget: ConversationDeliveryTarget
  recipientUserId: string
}

async function findCapturedGroupMessage(groupConversationKey: string, messageId: string) {
  const { adapterId } = parseConversationKey(groupConversationKey)
  return getDb()
    .connectorInboundJobs.where("[adapterId+sourceMessageId]")
    .equals([adapterId, messageId])
    .filter((row) => row.conversationKey === groupConversationKey)
    .first()
}

async function resolveGroupConversationRef(
  groupConversationKey: string,
  sourceMessageId?: string
): Promise<{ groupTarget: ConversationDeliveryTarget; groupRef: ConversationReference }> {
  const state = await getConnectorConversationState(groupConversationKey)
  const session = await findSessionByConversationKey(groupConversationKey)
  const groupTarget = state?.deliveryTarget ?? session?.platformBinding?.deliveryTarget
  if (!groupTarget || groupTarget.address.conversationKey !== groupConversationKey) {
    throw new Error("Private reply requires a captured group conversation destination")
  }
  if (groupTarget.address.scopeKind === "private") {
    throw new Error("Source conversation must be a group or channel, not a private chat")
  }
  if (sourceMessageId && groupTarget.sourceMessageId !== sourceMessageId) {
    const job = await findCapturedGroupMessage(groupConversationKey, sourceMessageId)
    if (!job?.event.conversationRef) {
      throw new Error(
        `Source group message '${sourceMessageId}' was not found in captured messages for this group`
      )
    }
    return { groupTarget, groupRef: job.event.conversationRef }
  }
  return { groupTarget, groupRef: groupTarget.conversationRef }
}

/**
 * A connector-bound run replies privately only out of the group it is bound
 * to (any thread of it); a desktop run, bound to no chat, may name any
 * captured group, and its confirmation card shows which.
 */
function assertRunMayUseGroup(groupConversationKey: string, ctx: BuiltInSkillContext): void {
  const bound = ctx.imBinding?.conversationKey
  if (!bound) return
  const group = parseConversationKey(groupConversationKey)
  const own = parseConversationKey(bound)
  if (
    group.platform !== own.platform ||
    group.adapterId !== own.adapterId ||
    group.remoteChatId !== own.remoteChatId
  ) {
    throw new Error("Private reply can only answer a sender in this conversation's own group")
  }
}

/** The platform user id of whoever sent the group message the reply answers. */
async function resolveGroupMessageSender(
  groupConversationKey: string,
  groupTarget: ConversationDeliveryTarget,
  sourceMessageId?: string
): Promise<string> {
  const anchorId = sourceMessageId ?? groupTarget.sourceMessageId
  if (!anchorId) {
    throw new Error(
      "Private reply requires a captured group message to identify its sender; pass sourceMessageId"
    )
  }
  const job = await findCapturedGroupMessage(groupConversationKey, anchorId)
  const sender = job?.event.sender?.remoteUserId?.trim()
  if (!sender) {
    throw new Error(
      `The sender of group message '${anchorId}' is not among the captured messages for this group`
    )
  }
  return sender
}

async function resolvePrivateReplyTarget(
  args: Args,
  ctx: BuiltInSkillContext
): Promise<ResolvedPrivateReplyTarget> {
  assertRunMayUseGroup(args.groupConversationKey, ctx)
  const parsed = parseConversationKey(args.groupConversationKey)
  const { getRunningAdapter } = await import("@/lib/connectors/lifecycle")
  const adapter = getRunningAdapter(parsed.adapterId)?.adapter
  if (!adapter || adapter.health().state !== "running") {
    throw new Error("Private reply requires a running connector adapter")
  }
  const { groupTarget, groupRef } = await resolveGroupConversationRef(
    args.groupConversationKey,
    args.sourceMessageId
  )
  if (adapter.buildGroupPrivateReplyTarget) {
    const built = await adapter.buildGroupPrivateReplyTarget({
      groupConversationKey: args.groupConversationKey,
      groupConversationRef: groupRef,
      ...(args.recipientUserId ? { recipientUserId: args.recipientUserId } : {}),
      ...(args.sourceMessageId ? { sourceMessageId: args.sourceMessageId } : {}),
    })
    if (built) {
      return {
        adapterId: adapter.id,
        ...built,
      }
    }
  }

  // Fallback for platforms without cross-scene passive replies: reuse an
  // already-captured private conversation with the group message's sender.
  const sender = await resolveGroupMessageSender(
    args.groupConversationKey,
    groupTarget,
    args.sourceMessageId
  )
  if (args.recipientUserId && args.recipientUserId !== sender) {
    throw new Error("Private reply can only target the original group message sender")
  }
  const directKey = buildConversationKey(parsed.platform, parsed.adapterId, sender)
  const directState = await getConnectorConversationState(directKey)
  const directSession = await findSessionByConversationKey(directKey)
  const directTarget = directState?.deliveryTarget ?? directSession?.platformBinding?.deliveryTarget
  if (directTarget && directTarget.address.conversationKey === directKey) {
    return {
      adapterId: adapter.id,
      conversationKey: directKey,
      conversationRef: directTarget.conversationRef,
      deliveryTarget: directTarget,
      recipientUserId: sender,
    }
  }

  throw new Error(
    "This connector does not support group-to-private reply and has no captured private conversation with the sender"
  )
}

const skill: BuiltInSkill<typeof schema> = {
  id: "im.reply_privately",
  mcpToolName: "im_reply_privately",
  family: "im",
  platforms: "any",
  label: { en: "Reply privately to sender", "zh-CN": "私聊回复发言人" },
  description: {
    en: "Send a governed private reply to the original sender of a group message (sharing the group message's passive reply quota where supported, such as QQ Official group-to-C2C).",
    "zh-CN":
      "向群消息的原发送者发起受治理的私聊回复（在 QQ 官方机器人等支持的平台上复用群消息被动回复额度，需满足好友关系与目标授权）。",
  },
  mutation: "write",
  imAccess: "opt-in",
  requires: [],
  inputSchema: schema,
  preflight: async (args, ctx) => {
    await resolvePrivateReplyTarget(args, ctx)
  },
  hitlSurface: (args) =>
    buildConfirmSurface({
      surfaceId: `reply_privately_${crypto.randomUUID()}`,
      title: "Reply privately to group sender",
      summary: previewText(args.message),
      details: [
        { label: "Source group", value: args.groupConversationKey },
        ...(args.recipientUserId ? [{ label: "Recipient", value: args.recipientUserId }] : []),
        ...(args.sourceMessageId ? [{ label: "Message", value: args.sourceMessageId }] : []),
      ],
    }),
  execute: async (args, ctx) => {
    ctx.signal?.throwIfAborted()
    const { hasNoLeakingPiiDeep } = await import("@cognia/redact")
    if (!hasNoLeakingPiiDeep(args.message)) {
      return {
        status: "denied",
        reason: "pii_blocked",
        message: "Private reply rejected by the PII gate — redact identifiers and retry.",
      }
    }
    const target = await resolvePrivateReplyTarget(args, ctx)
    ctx.signal?.throwIfAborted()
    const { enqueueAuthorized } = await import("@/lib/connectors/delivery-gateway")
    const runScope = resolveBuiltInSkillRunScope(ctx)
    const result = await enqueueAuthorized(
      {
        personalContext: personalSinkHost.personalSinkContextForRun(
          { sessionId: runScope.sessionId, executionRunId: runScope.runId },
          "skill run unavailable"
        ),
        adapterId: target.adapterId,
        conversationKey: target.conversationKey,
        source: "skill",
        authorization: skillDeliveryAuthorization(ctx, "im.reply_privately"),
        request: {
          conversationRef: target.conversationRef,
          deliveryTarget: target.deliveryTarget,
          segments: [{ type: "text", text: args.message }],
          metadata: { idempotencyKey: `reply-privately:${crypto.randomUUID()}` },
        },
      },
      {
        signal: ctx.signal,
        executionContext: { sessionId: runScope.sessionId, executionRunId: runScope.runId },
      }
    )
    return {
      status: result.kind,
      conversationKey: target.conversationKey,
      recipientUserId: target.recipientUserId,
    }
  },
}

registerBuiltInSkill(skill)
