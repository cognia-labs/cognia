/**
 * SLA escalation actions (IM delegation slice 1B). One function per
 * `EscalationAction` type, dispatched by `runEscalationAction`. Every action
 * returns an outcome instead of throwing so the sweep can audit
 * `sla.escalation_action_failed` and keep walking the chain.
 *
 *   - notify     → Notification Center + toast, one entry per wait and step.
 *   - reassign   → `setAssignee(..., { via: "sla-escalation" })` — routing
 *                  follows the assignment (slice 1A) — then the assignment
 *                  notification.
 *   - switchMode → `updateConversationConfigSection({ section: "behavior",
 *                  source: "sla-escalation" })`.
 *   - urgent     → Lark-only (`PlatformAdapter.sendUrgent`): a notice message
 *                  is enqueued through the governed gateway (source "manual",
 *                  planned by the outbound policy), awaited to a terminal
 *                  status, then the platform message id is escalated through
 *                  the gateway's `urgent`. Another try of the same action goes
 *                  on with the notice it already queued; the next wait has its
 *                  own. Any other platform → outcome
 *                  `unsupported_platform` (INTENTIONALLY INERT — see the type
 *                  doc in `types/connectors/escalation.ts`; the editor renders
 *                  the action disabled and its test pins that).
 *
 * Every action acts for ONE overdue wait (`ctx.wait`). `reassign` and
 * `switchMode` check it in the transaction that writes; `urgent` checks it
 * before each of its two sends. A wait that ended meanwhile is the outcome
 * `sla_wait_ended`, and nothing is written or sent for it.
 *
 * A disabled bot's waits still remind staff: only `notify` runs for it. The
 * others change the conversation or leave through the bot, so they are refused
 * as `adapter_disabled`.
 *
 * Both sends of an urgent step are planned by the outbound policy (ADR-0239)
 * as unattended deliveries of the sweep. What a person configured in the
 * policy is their grant: the step's target conversation for the notice, and
 * its user ids for the push. A plugin may not widen either
 * (`assertNoAddedUrgentReach`), so the stored policy is a person's. Anything
 * else the policy would refuse fails the action: the push cannot wait for a
 * person, and a notice held as a draft has no message id to push.
 *
 * PATTERN NOTE — like `IM_FAILURE_NOTICE`, the canned notice texts are inline
 * bilingual "zh / en" (this runs on the sweep, outside React).
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import type { AdapterInstanceRow, ConversationOverrideRow } from "@/lib/db/connector-types"
import type { EscalationAction } from "@cognia/plugin-contract/types/connectors/escalation"
import { isUrgentCapablePlatform } from "@cognia/plugin-contract/types/connectors/escalation"
import type { NotificationInput } from "@/types/notifications"
import { notify as notifyCenter } from "@/lib/notifications/runtime"
import {
  ConversationStateConflictError,
  isSlaWaitOpen,
  readForResolution,
  setAssignee as setAssigneeDb,
  updateConversationConfigSection as updateConfigSectionDb,
  type ConversationAssignee,
  type SlaWait,
} from "@/lib/db/conversation-overrides"
import {
  latestJobByIdempotencyKey,
  waitForOutboundTerminal as waitForOutboundTerminalDb,
} from "@/lib/db/outbound-jobs"
import {
  enqueueAuthorized as enqueueAuthorizedGateway,
  urgentGoverned as urgentGovernedGateway,
} from "@/lib/connectors/delivery-gateway"
import type { OutboundAuthorization } from "@/lib/policy/action-review/plan-delivery"
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"
import {
  conversationTarget,
  outboundFingerprint,
  personTarget,
} from "@/lib/policy/action-review/outbound-targets"
import { resolveEscalationPolicy } from "./policy"
import { findSessionByConversationKey as findSessionDb } from "@/lib/connectors/session-bindings"
import { getBus as getConnectorBus } from "@/lib/connectors/bus"
import {
  assignmentHref,
  notifyAssignmentChanged as notifyAssignmentChangedDefault,
} from "@/lib/connectors/assignment/notify-assignment"

/** How long the `urgent` action waits for the notice message to reach a terminal outbound status. */
export const URGENT_NOTICE_TIMEOUT_MS = 30_000

export const SLA_ESCALATION_NOTICE = {
  overdue: {
    title: "SLA 已超时 / SLA breached",
    body: (minutes: number, step: number) =>
      `会话已超时 ${minutes} 分钟未回复（升级 L${step + 1}）/ No reply ${minutes} min past the SLA (escalation L${step + 1})`,
  },
  urgent: {
    text: (minutes: number, sourceKey?: string) =>
      `⚠️ SLA 升级 / SLA escalation: 该会话已超时 ${minutes} 分钟未回复，请尽快处理。/ This conversation has been waiting ${minutes} min past its SLA — please pick it up.` +
      (sourceKey ? `\n(${sourceKey})` : ""),
  },
} as const

export interface EscalationActionContext {
  adapter: AdapterInstanceRow
  row: ConversationOverrideRow
  conversationKey: string
  /** 0-based index of the step being executed, and of the action within it. */
  stepIndex: number
  actionIndex: number
  /** Whole minutes past the deadline at execution time. */
  overdueMinutes: number
  now: number
  /** The overdue wait this step escalates. */
  wait: SlaWait
}

/** Outcome of an action whose wait was answered, resolved, snoozed or replaced first. */
export const SLA_WAIT_ENDED = "sla_wait_ended"

export type EscalationActionOutcome = { ok: true } | { ok: false; reason: string; message?: string }

export interface EscalationActionDeps {
  notify?: (input: NotificationInput) => Promise<string>
  setAssignee?: typeof setAssigneeDb
  notifyAssignmentChanged?: typeof notifyAssignmentChangedDefault
  updateConversationConfigSection?: typeof updateConfigSectionDb
  enqueueAuthorized?: typeof enqueueAuthorizedGateway
  waitForOutboundTerminal?: typeof waitForOutboundTerminalDb
  findNotice?: typeof latestJobByIdempotencyKey
  findSessionByConversationKey?: typeof findSessionDb
  urgentGoverned?: typeof urgentGovernedGateway
  getBus?: () => Pick<ReturnType<typeof getConnectorBus>, "getAdapter">
  isWaitOpen?: (conversationKey: string, wait: SlaWait) => Promise<boolean>
}

async function isWaitOpenDb(conversationKey: string, wait: SlaWait): Promise<boolean> {
  return isSlaWaitOpen(await readForResolution(conversationKey), wait)
}

function fail(reason: string, err?: unknown): EscalationActionOutcome {
  return {
    ok: false,
    reason,
    ...(err !== undefined ? { message: err instanceof Error ? err.message : String(err) } : {}),
  }
}

/** Names one wait of a conversation, so what was sent for another is never taken for this one's. */
function waitKey(ctx: Pick<EscalationActionContext, "conversationKey" | "wait">): string {
  const { slaInboundMessageId, nextResponseDueAt } = ctx.wait
  return `${ctx.conversationKey}:${slaInboundMessageId ?? ""}:${nextResponseDueAt}`
}

async function runNotify(
  ctx: EscalationActionContext,
  deps: EscalationActionDeps
): Promise<EscalationActionOutcome> {
  const notify = deps.notify ?? notifyCenter
  try {
    await notify(
      {
        source: "connector",
        level: "warning",
        title: SLA_ESCALATION_NOTICE.overdue.title,
        body: SLA_ESCALATION_NOTICE.overdue.body(ctx.overdueMinutes, ctx.stepIndex),
        channels: ["center", "toast"],
        href: assignmentHref(ctx.conversationKey),
        groupKey: ctx.conversationKey,
        dedupeKey: `sla:${waitKey(ctx)}:${ctx.stepIndex}`,
        sourceRef: { kind: "conversation", id: ctx.conversationKey },
        directed: true,
        meta: { kind: "sla-escalation", step: ctx.stepIndex, overdueMinutes: ctx.overdueMinutes },
      },
      { personalContext: personalSinkHost.explicitHostPersonalSinkContext("background-service") }
    )
    return { ok: true }
  } catch (err) {
    return fail("notify_failed", err)
  }
}

async function runReassign(
  ctx: EscalationActionContext,
  assignee: ConversationAssignee,
  deps: EscalationActionDeps
): Promise<EscalationActionOutcome> {
  const setAssignee = deps.setAssignee ?? setAssigneeDb
  const notifyAssignmentChanged = deps.notifyAssignmentChanged ?? notifyAssignmentChangedDefault
  try {
    await setAssignee(ctx.conversationKey, assignee, {
      sessionId: ctx.row.sessionId,
      via: "sla-escalation",
      adapterId: ctx.adapter.id,
      expectedSlaWait: ctx.wait,
    })
  } catch (err) {
    if (err instanceof ConversationStateConflictError) return fail(SLA_WAIT_ENDED)
    return fail("reassign_failed", err)
  }
  await notifyAssignmentChanged({
    conversationKey: ctx.conversationKey,
    from: ctx.row.assignee ?? null,
    to: assignee,
    via: "sla-escalation",
  })
  return { ok: true }
}

async function runSwitchMode(
  ctx: EscalationActionContext,
  mode: "manual" | "draft",
  deps: EscalationActionDeps
): Promise<EscalationActionOutcome> {
  const update = deps.updateConversationConfigSection ?? updateConfigSectionDb
  try {
    await update({
      adapterId: ctx.adapter.id,
      conversationKey: ctx.conversationKey,
      sessionId: ctx.row.sessionId,
      section: "behavior",
      patch: {
        mode,
        // The axis-native counterpart, written alongside its legacy mirror.
        autonomy: mode === "manual" ? "observe" : "suggest",
        // Provenance. Without it the effective-config facade collapses an
        // escalation-driven change to `conversation-override`, so the ladder
        // rewriting a conversation's mode was invisible in every UI — the same
        // defect `routingSource: "assignment"` was added to fix.
        modeForcedBy: "escalation",
        // Snapshot ONCE so a later unassign can undo an escalation-forced mode
        // while an assignment is in force. Without this `restoreMode` had
        // nothing to restore and the escalation's choice outlived the
        // assignment that framed it.
        ...(ctx.row.routingSource === "assignment" && ctx.row.assignmentPreviousMode === undefined
          ? {
              assignmentPreviousMode: ctx.row.mode ?? null,
              assignmentPreviousAutonomy: ctx.row.autonomy ?? null,
              assignmentPreviousEngagement: ctx.row.engagement ?? null,
            }
          : {}),
      },
      source: "sla-escalation",
      expectedSlaWait: ctx.wait,
    })
    return { ok: true }
  } catch (err) {
    if (err instanceof ConversationStateConflictError) return fail(SLA_WAIT_ENDED)
    return fail("switch_mode_failed", err)
  }
}

/**
 * What authorizes an urgent step's sends: the sweep, unattended, with the
 * step's target conversation and user ids as the list of the person who
 * configured the policy (the conversation's override, else the bot's default).
 */
export function urgentAuthorization(
  ctx: Pick<EscalationActionContext, "adapter" | "row" | "conversationKey">,
  targetKey: string,
  userIds: readonly string[]
): OutboundAuthorization {
  const { source } = resolveEscalationPolicy(ctx.row, ctx.adapter)
  const fingerprints = [
    conversationTarget(targetKey),
    ...userIds.map((id) => personTarget(ctx.adapter.id, id)),
  ]
    .filter((target) => target !== undefined)
    .map(outboundFingerprint)
  return {
    kind: "unattended",
    ownerRef: `sla-escalation:${ctx.conversationKey}`,
    // A sweep answers no request: no origin thread, no fence.
    origin: {},
    policyGrants: [
      {
        policyRef:
          source === "override"
            ? `escalation:conversation:${ctx.conversationKey}`
            : `escalation:adapter:${ctx.adapter.id}`,
        fingerprints,
      },
    ],
  }
}

async function runUrgent(
  ctx: EscalationActionContext,
  action: Extract<EscalationAction, { type: "urgent" }>,
  deps: EscalationActionDeps
): Promise<EscalationActionOutcome> {
  // Dormancy pin: only Lark implements `sendUrgent`. Recorded, not thrown.
  if (!isUrgentCapablePlatform(ctx.adapter.type)) return fail("unsupported_platform")
  const userIds = (action.userIds ?? []).map((u) => u.trim()).filter(Boolean)
  if (userIds.length === 0) return fail("urgent_users_missing")
  const bus = (deps.getBus ?? getConnectorBus)()
  const live = bus.getAdapter(ctx.adapter.id)
  if (!live) return fail("adapter_offline")
  if (typeof live.sendUrgent !== "function") return fail("unsupported_platform")

  const targetKey = action.targetConversationKey?.trim() || ctx.conversationKey
  const findSession = deps.findSessionByConversationKey ?? findSessionDb
  const session = await findSession(targetKey).catch(() => undefined)
  const binding = session?.platformBinding
  if (!binding) return fail("no_bound_session")
  if (binding.adapterId !== ctx.adapter.id) return fail("target_adapter_mismatch")

  const enqueue = deps.enqueueAuthorized ?? enqueueAuthorizedGateway
  const waitTerminal = deps.waitForOutboundTerminal ?? waitForOutboundTerminalDb
  const isWaitOpen = deps.isWaitOpen ?? isWaitOpenDb
  const authorization = urgentAuthorization(ctx, targetKey, userIds)
  if (!(await isWaitOpen(ctx.conversationKey, ctx.wait))) return fail(SLA_WAIT_ENDED)
  const idempotencyKey = `sla-urgent:${waitKey(ctx)}:${ctx.stepIndex}:${ctx.actionIndex}:${targetKey}`
  // What an earlier try queued may have gone out since; only a failed one is sent anew.
  const earlier = await (deps.findNotice ?? latestJobByIdempotencyKey)(idempotencyKey)
  let terminal = earlier && (await waitTerminal(earlier.id, 0))
  if (!terminal || terminal.status === "deadlettered") {
    let jobId: string
    try {
      const result = await enqueue(
        {
          adapterId: ctx.adapter.id,
          conversationKey: targetKey,
          request: {
            conversationRef: binding.conversationRef,
            deliveryTarget: binding.deliveryTarget,
            segments: [
              {
                type: "text",
                text: SLA_ESCALATION_NOTICE.urgent.text(
                  ctx.overdueMinutes,
                  targetKey === ctx.conversationKey ? undefined : ctx.conversationKey
                ),
              },
            ],
            metadata: { idempotencyKey },
          },
          source: "manual",
          authorization,
          personalContext: explicitHostPersonalSinkContext("fixed-notice"),
        },
        { executionContext: { sessionId: session.id, automation: "service" } }
      )
      if (result.kind === "drafted") return fail("notice_held", result.draft.id)
      jobId = result.job.id
    } catch (err) {
      return fail("notice_enqueue_failed", err)
    }
    terminal = await waitTerminal(jobId, URGENT_NOTICE_TIMEOUT_MS)
  }
  if (!terminal || terminal.status !== "sent" || !terminal.platformMessageId) {
    return fail("notice_not_delivered", terminal?.lastError ?? terminal?.status ?? "timeout")
  }
  // Delivery can take the whole timeout, long enough for someone to answer.
  if (!(await isWaitOpen(ctx.conversationKey, ctx.wait))) return fail(SLA_WAIT_ENDED)
  const result = await (deps.urgentGoverned ?? urgentGovernedGateway)({
    adapterId: ctx.adapter.id,
    messageId: terminal.platformMessageId,
    userIds,
    ...(action.via ? { via: action.via } : {}),
    conversationKey: targetKey,
    source: "manual",
    authorization,
    personalContext: explicitHostPersonalSinkContext("fixed-notice"),
    auditFields: { slaConversationKey: ctx.conversationKey, step: ctx.stepIndex },
  })
  if (!result.ok) return fail(result.error?.code ?? "urgent_failed", result.error?.message)
  return { ok: true }
}

/** Execute one escalation action; never throws. */
export async function runEscalationAction(
  ctx: EscalationActionContext,
  action: EscalationAction,
  deps: EscalationActionDeps = {}
): Promise<EscalationActionOutcome> {
  try {
    if (!ctx.adapter.enabled && action.type !== "notify") return fail("adapter_disabled")
    switch (action.type) {
      case "notify":
        return await runNotify(ctx, deps)
      case "reassign":
        return await runReassign(ctx, action.assignee, deps)
      case "switchMode":
        return await runSwitchMode(ctx, action.mode, deps)
      case "urgent":
        return await runUrgent(ctx, action, deps)
      default:
        return fail("action_type_unknown", (action as { type?: string }).type)
    }
  } catch (err) {
    return fail("action_threw", err)
  }
}
