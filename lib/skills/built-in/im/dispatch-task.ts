/**
 * `im.dispatch_task` — lead-agent task dispatch (W4 任务派发).
 *
 * A lead agent decomposes work and farms a sub-task out to a dedicated
 * conversation: create a NEW group chat (or target an existing conversation),
 * BIND a responder (Agent Team or character) to it via the per-conversation
 * override row, post the task brief as the first message, and — for teams —
 * optionally kick off the team run immediately. Follow-ups then happen in the
 * sub-task's own chat (inbound routes to the bound responder).
 *
 * Superset of `im.create_chat`'s flow; reuses `bootstrapConversation`,
 * `upsertByConversationKey`, the durable outbound queue, and
 * `startTeamRunFromIM` — no new dispatch machinery.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import { z } from "zod"

import type { ChatSession } from "@cognia/agent-config-types"
import type { ConversationReference } from "@/types/connectors/event"
import type { ConnectorDraftPostApprovalAction } from "@/lib/db/connector-types"
import { registerBuiltInSkill } from "../registry"
import type { BuiltInSkill, BuiltInSkillContext } from "../types"
import { resolveBuiltInSkillRunScope } from "../context"
import { buildConfirmSurface } from "../_shared/confirm-surface"
import {
  previewText,
  requireMethod,
  resolveChatCapableAdapter,
  skillDeliveryAuthorization,
  withScopeCapture,
} from "./_helpers"

function stableDispatchDigest(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

function dispatchOperationSeed(args: z.infer<typeof schema>, ctx: BuiltInSkillContext): string {
  const auth = ctx.outboundAuthorization
  const scopeKey =
    (auth?.kind === "tool-call" ? auth.toolUseId : undefined) ?? ctx.executionRunId ?? ctx.sessionId
  const digest = stableDispatchDigest(
    JSON.stringify([
      args.title,
      args.brief,
      args.existingConversationKey ?? "",
      args.respondWithTeamId ?? "",
      args.respondWithCharacterId ?? "",
      [...(args.memberIds ?? [])].sort(),
    ])
  )
  return `${scopeKey}:${digest}`
}

function initiatorUserIdOf(ctx: BuiltInSkillContext): string | undefined {
  if (!Array.isArray(ctx.actingSenders) || ctx.actingSenders.length !== 1) return undefined
  return ctx.actingSenders[0]?.remoteUserId || undefined
}

const schema = z
  .object({
    title: z
      .string()
      .min(1)
      .describe("Task headline — becomes the new chat's name and the message headline."),
    brief: z
      .string()
      .min(1)
      .describe("Sub-task description posted into the target chat as the dispatch message."),
    respondWithTeamId: z
      .string()
      .optional()
      .describe(
        "Agent Team to bind as the conversation's responder. Exactly one of respondWithTeamId / respondWithCharacterId."
      ),
    respondWithCharacterId: z
      .string()
      .optional()
      .describe(
        "Character to bind as the conversation's responder. Exactly one of respondWithTeamId / respondWithCharacterId."
      ),
    memberIds: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "Canonical platform member ids to invite (create-new-chat path only). Resolve emails/phones/names → ids via im_resolve_contact first."
      ),
    existingConversationKey: z
      .string()
      .optional()
      .describe(
        "Target an existing conversation (platform:adapterId:chatId) instead of creating a new chat."
      ),
    adapterId: z
      .string()
      .optional()
      .describe(
        "Bot instance to create the chat as (create-new path). Defaults to the current conversation's bot, or the single capable bot on desktop."
      ),
    startRun: z
      .boolean()
      .optional()
      .describe(
        "Kick off the bound team's run immediately with the brief as its goal. Defaults to true when respondWithTeamId is set; ignored for characters."
      ),
  })
  .refine((v) => Boolean(v.respondWithTeamId) !== Boolean(v.respondWithCharacterId), {
    message: "Provide exactly one responder: respondWithTeamId OR respondWithCharacterId.",
  })

interface ResolvedTarget {
  conversationKey: string
  sessionId: string
  session?: ChatSession
  adapterId: string
  conversationRef: ConversationReference
  chatId?: string
  created: boolean
  invalidMemberIds?: string[]
}

/**
 * Resolve where the task lands: an existing bound conversation
 * (`existingConversationKey`) or a freshly created + bootstrapped group chat.
 *
 * ADV08: On the create-new-chat path, when outbound policy will hold the brief
 * as a draft awaiting human approval, defer `createChat` and member invites
 * until approval (`pendingChat`) instead of creating a group prematurely.
 */
async function resolveTarget(
  args: z.infer<typeof schema>,
  ctx: BuiltInSkillContext,
  chatIdempotencyKey: string,
  briefIdempotencyKey: string,
  messageText: string
): Promise<ResolvedTarget & { pendingChat?: ConnectorDraftPostApprovalAction["pendingChat"] }> {
  if (args.existingConversationKey) {
    const { parseConversationKey } = await import("@/types/connectors/event")
    const parsed = parseConversationKey(args.existingConversationKey)
    const { findSessionByConversationKey } = await import("@/lib/connectors/session-bindings")
    const session = await findSessionByConversationKey(args.existingConversationKey)
    if (!session) {
      throw new Error(
        `Unknown conversation ${args.existingConversationKey} — no bound session exists. Create a new chat instead (omit existingConversationKey) or pass a conversationKey from the Inbox.`
      )
    }
    return {
      conversationKey: args.existingConversationKey,
      sessionId: session.id,
      session,
      adapterId: parsed.adapterId,
      conversationRef: session.platformBinding?.conversationRef ?? {
        platform: parsed.platform,
        adapterId: parsed.adapterId,
        channelId: parsed.remoteChatId,
      },
      created: false,
    }
  }

  const resolved = await resolveChatCapableAdapter(ctx, ["chat.create"], args.adapterId)
  const createChat = requireMethod(resolved, "createChat")
  const pendingChatId = `pending:${chatIdempotencyKey}`
  const pendingConversationKey = `${resolved.platform}:${resolved.adapterId}:${pendingChatId}`
  const runScope = resolveBuiltInSkillRunScope(ctx)
  const { planDelivery } = await import("@/lib/policy/action-review/plan-delivery")
  const preplan = await planDelivery({
    adapterId: resolved.adapterId,
    conversationKey: pendingConversationKey,
    source: "skill",
    personalContext: personalSinkHost.personalSinkContextForRun(
      {
        sessionId: runScope.sessionId,
        executionRunId: runScope.runId,
      },
      "skill run unavailable"
    ),
    payload: {
      conversationRef: {
        platform: resolved.platform,
        adapterId: resolved.adapterId,
        channelId: pendingChatId,
      },
      segments: [{ type: "text", text: messageText }],
      metadata: { idempotencyKey: briefIdempotencyKey },
    },
    canNarrowPersonal: true,
    authorization: skillDeliveryAuthorization(ctx, "im.dispatch_task", {
      createdConversation: true,
    }),
  })
  if (preplan.action !== "send") {
    // Outbound policy will hold (or deny) the brief: do NOT create the remote
    // group chat or invite members before human approval (ADV08).
    return {
      conversationKey: pendingConversationKey,
      sessionId: runScope.sessionId ?? "",
      adapterId: resolved.adapterId,
      conversationRef: {
        platform: resolved.platform,
        adapterId: resolved.adapterId,
        channelId: pendingChatId,
      },
      created: false,
      pendingChat: {
        platform: resolved.platform,
        adapterId: resolved.adapterId,
        title: args.title,
        memberIds: args.memberIds ?? [],
        chatIdempotencyKey,
      },
    }
  }

  const result = await withScopeCapture(resolved.adapterId, () =>
    createChat({
      name: args.title,
      memberIds: args.memberIds ?? [],
      idempotencyKey: chatIdempotencyKey,
    })
  )
  const { bootstrapConversation } = await import("@/lib/connectors/conversation-bootstrap")
  const bootstrap = await bootstrapConversation({
    platform: resolved.platform,
    adapterId: resolved.adapterId,
    remoteChatId: result.chatId,
    name: args.title,
    source: "im.dispatch_task",
  })
  const session = await (async () => {
    try {
      const { getDb } = await import("@/lib/db/schema")
      return await getDb().sessions.get(bootstrap.sessionId)
    } catch {
      return undefined
    }
  })()
  return {
    conversationKey: bootstrap.conversationKey,
    sessionId: bootstrap.sessionId,
    ...(session ? { session } : {}),
    adapterId: resolved.adapterId,
    conversationRef: {
      platform: resolved.platform,
      adapterId: resolved.adapterId,
      channelId: result.chatId,
    },
    chatId: result.chatId,
    created: true,
    invalidMemberIds: result.invalidMemberIds,
  }
}

const skill: BuiltInSkill<typeof schema> = {
  id: "im.dispatch_task",
  family: "im",
  label: { en: "Dispatch task", "zh-CN": "任务派发" },
  description: {
    en: "Dispatch a sub-task to a dedicated conversation: create a new group chat (or target an existing one), bind an Agent Team or character as its responder, post the task brief, and optionally start the team run immediately.",
    "zh-CN":
      "把子任务派发到专属会话：创建新群聊（或指向既有会话），为其绑定 Agent 团队或角色作为响应者，发布任务简报，并可选立即启动团队运行。",
  },
  platforms: "any",
  // Blast radius: creates chats + rebinds conversation routing + starts team
  // runs — IM channels must allowlist it; desktop invocations are HITL-gated.
  // No `requires`: the existing-conversation path needs no chat-management
  // capability; the create path checks `chat.create` at execute time.
  mutation: "write",
  imAccess: "opt-in",
  mcpToolName: "im_dispatch_task",
  inputSchema: schema,
  execute: async (args, ctx) => {
    // D12-03: Check the composed brief against the PII gate BEFORE creating any
    // group chat or mutating conversation routing.
    const messageText = `【${args.title}】\n${args.brief}`
    const { hasNoLeakingPiiDeep } = await import("@cognia/redact")
    if (!hasNoLeakingPiiDeep(messageText)) {
      const { appendAudit } = await import("@/lib/connectors/audit")
      const adapterId = args.adapterId ?? "unknown"
      await appendAudit({
        adapterId,
        kind: "adapter.error",
        at: Date.now(),
        ...(args.existingConversationKey ? { conversationKey: args.existingConversationKey } : {}),
        reason: "pii_blocked",
        message:
          "im.dispatch_task brief rejected by PII gate before chat creation or routing change",
      })
      return {
        ...(args.existingConversationKey ? { conversationKey: args.existingConversationKey } : {}),
        created: false,
        brief: "pii_blocked" as const,
        ...(args.respondWithTeamId && args.startRun !== false
          ? { run: "pii_blocked" as const }
          : {}),
      }
    }

    const opSeed = dispatchOperationSeed(args, ctx)
    const chatIdempotencyKey = `dispatch-chat:${opSeed}`
    const briefIdempotencyKey = `dispatch-brief:${opSeed}`
    const teamRunId = `dispatch-team:${opSeed}`
    const initiatorUserId = initiatorUserIdOf(ctx)
    const target = await resolveTarget(
      args,
      ctx,
      chatIdempotencyKey,
      briefIdempotencyKey,
      messageText
    )

    // A05: Binding a responder clears competing higher-priority routes and
    // explicit disable sentinels so the requested responder actually takes effect.
    const overridePatch: ConnectorDraftPostApprovalAction["overridePatch"] = args.respondWithTeamId
      ? {
          squadId: args.respondWithTeamId,
          squadDisabled: undefined,
          workflowId: undefined,
          workflowDisabled: true,
          characterTeamId: undefined,
        }
      : {
          characterId: args.respondWithCharacterId,
          characterDisabled: undefined,
          squadId: undefined,
          squadDisabled: true,
          workflowId: undefined,
          workflowDisabled: true,
          characterTeamId: undefined,
        }

    const postApprovalAction: ConnectorDraftPostApprovalAction = {
      kind: "dispatch_task",
      conversationKey: target.conversationKey,
      sessionId: target.sessionId,
      adapterId: target.adapterId,
      briefTitle: args.title,
      ...(target.pendingChat ? { pendingChat: target.pendingChat } : {}),
      overridePatch,
      ...(args.respondWithTeamId && args.startRun !== false
        ? {
            teamRun: {
              teamId: args.respondWithTeamId,
              goal: args.brief,
              runId: teamRunId,
              ...(initiatorUserId ? { initiatorUserId } : {}),
            },
          }
        : {}),
      status: "pending",
    }

    // D12-03: Enqueue/plan the brief BEFORE mutating responder routing. If
    // outbound policy holds the brief as a draft, defer both the responder
    // override and the team run until a human approves that draft.
    const { enqueueAuthorized } = await import("@/lib/connectors/delivery-gateway")
    const runScope = resolveBuiltInSkillRunScope(ctx)
    const delivered = await enqueueAuthorized(
      {
        personalContext: personalSinkHost.personalSinkContextForRun(
          {
            sessionId: runScope.sessionId,
            executionRunId: runScope.runId,
          },
          "skill run unavailable"
        ),
        adapterId: target.adapterId,
        conversationKey: target.conversationKey,
        request: {
          conversationRef: target.conversationRef,
          segments: [{ type: "text", text: messageText }],
          metadata: { idempotencyKey: briefIdempotencyKey },
        },
        source: "skill",
        authorization: skillDeliveryAuthorization(ctx, "im.dispatch_task", {
          createdConversation: target.created || Boolean(target.pendingChat),
        }),
        draftPostApprovalAction: postApprovalAction,
      },
      {
        signal: ctx.signal,
        executionContext: { sessionId: runScope.sessionId, executionRunId: runScope.runId },
      }
    )

    const existingApprovedDraft =
      delivered.kind === "drafted" && delivered.draft.status === "approved"
        ? delivered.draft
        : undefined
    const brief: "queued" | "drafted" =
      delivered.kind === "queued" || existingApprovedDraft ? "queued" : "drafted"
    const jobId =
      delivered.kind === "queued" ? delivered.job.id : existingApprovedDraft?.approvedJobId
    const draftId = delivered.kind === "drafted" ? delivered.draft.id : undefined

    let run: string | undefined
    let runId: string | undefined
    let blockers: import("@/lib/squads/squad-readiness").SquadReadinessBlocker[] | undefined
    if (existingApprovedDraft) {
      // ADV08: Retrying a dispatch whose draft was already approved returns
      // the materialized conversation & Squad state rather than stale pending info.
      const action = existingApprovedDraft.postApprovalAction
      if (action?.launchedRunId) runId = action.launchedRunId
      if (args.respondWithTeamId && args.startRun !== false) {
        run = action?.status === "completed" ? "started" : (action?.lastReason ?? "approved")
      }
    } else if (brief === "queued") {
      const { ASSIGNMENT_ROUTING_MARKER_CLEAR, upsertByConversationKey } =
        await import("@/lib/db/conversation-overrides")
      await upsertByConversationKey({
        conversationKey: target.conversationKey,
        sessionId: target.sessionId,
        ...overridePatch,
        ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
      })

      // Auto-run: teams only (a bound character responds to the NEXT inbound in
      // the chat — there is nothing to "start").
      if (args.respondWithTeamId && args.startRun !== false) {
        const { startTeamRunFromIM } = await import("@/lib/connectors/team-dispatch")
        const res = await startTeamRunFromIM({
          teamId: args.respondWithTeamId,
          goal: args.brief,
          runId: teamRunId,
          adapterId: target.adapterId,
          conversationKey: target.conversationKey,
          sessionId: target.sessionId,
          ...(target.session ? { session: target.session } : {}),
          ...(initiatorUserId ? { initiatorUserId } : {}),
        })
        run = res.started ? "started" : (res.reason ?? "dispatch_error")
        if (res.runId) runId = res.runId
        if (res.blockers?.length) blockers = res.blockers
      }
    } else if (args.respondWithTeamId && args.startRun !== false) {
      // Held as draft: responder binding + team launch execute on draft approval.
      run = "drafted"
    }

    const { appendAudit } = await import("@/lib/connectors/audit")
    await appendAudit({
      adapterId: target.adapterId,
      kind: "task.dispatched",
      at: Date.now(),
      conversationKey: target.conversationKey,
      fields: {
        conversationKey: target.conversationKey,
        ...(args.respondWithTeamId ? { teamId: args.respondWithTeamId } : {}),
        ...(args.respondWithCharacterId ? { characterId: args.respondWithCharacterId } : {}),
        created: target.created,
        brief,
        ...(jobId ? { jobId } : {}),
        ...(draftId ? { draftId } : {}),
        ...(run !== undefined ? { runStarted: run === "started" } : {}),
        ...(runId ? { runId } : {}),
      },
    })

    const effectiveConversationKey =
      existingApprovedDraft?.postApprovalAction?.createdChat?.conversationKey ??
      existingApprovedDraft?.conversationKey ??
      target.conversationKey
    const effectiveSessionId =
      existingApprovedDraft?.postApprovalAction?.createdChat?.sessionId ??
      existingApprovedDraft?.sessionId ??
      target.sessionId
    const effectiveChatId =
      existingApprovedDraft?.postApprovalAction?.createdChat?.chatId ?? target.chatId
    const effectiveCreated =
      Boolean(existingApprovedDraft?.postApprovalAction?.createdChat) || target.created

    return {
      conversationKey: effectiveConversationKey,
      sessionId: effectiveSessionId,
      ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
      created: effectiveCreated,
      ...(brief === "queued"
        ? {
            bound: args.respondWithTeamId
              ? { teamId: args.respondWithTeamId }
              : { characterId: args.respondWithCharacterId },
          }
        : {
            pendingBind: args.respondWithTeamId
              ? { teamId: args.respondWithTeamId }
              : { characterId: args.respondWithCharacterId },
          }),
      brief,
      ...(jobId ? { jobId } : {}),
      ...(draftId ? { draftId } : {}),
      ...(run !== undefined ? { run } : {}),
      ...(runId ? { runId } : {}),
      ...(blockers?.length ? { blockers } : {}),
      ...(target.invalidMemberIds?.length ? { invalidMemberIds: target.invalidMemberIds } : {}),
    }
  },
  hitlSurface: (args) =>
    buildConfirmSurface({
      surfaceId: `sfc_im_dispatch_task_${Date.now().toString(36)}`,
      title: "Dispatch task",
      summary: `Dispatch the task "${args.title}" to ${
        args.existingConversationKey
          ? "an existing conversation"
          : `a new group chat with ${args.memberIds?.length ?? 0} member(s)`
      }.`,
      details: [
        {
          label: "Target",
          value: args.existingConversationKey ?? `new chat "${args.title}"`,
        },
        {
          label: "Responder",
          value: args.respondWithTeamId
            ? `team ${args.respondWithTeamId}`
            : `character ${args.respondWithCharacterId ?? ""}`,
        },
        { label: "Brief", value: previewText(args.brief) },
        ...(args.respondWithTeamId
          ? [{ label: "Start run", value: args.startRun !== false ? "immediately" : "no" }]
          : []),
      ],
    }),
}

registerBuiltInSkill(skill)
