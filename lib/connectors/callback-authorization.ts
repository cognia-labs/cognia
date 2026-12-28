/**
 * Unified callback authorization guard (plan 2026-07-24 Phase 2).
 *
 * One decision layer in front of EVERY connector-callback consumer — the
 * Execution Run control short-circuit, wf_approve / wf_cancel /
 * wf_fanout_* / tool_approve / skill_invoke / help_quick_command, and the
 * generic A2UI bridge hand-off. Before this guard, the workflow/tool/skill
 * short-circuits executed on binding presence alone: anyone who could SEE a
 * card in a group could approve someone else's workflow or tool call. Card
 * visibility is not permission.
 *
 * Trust model: `event.user` comes from the transport-verified platform
 * envelope (Rust-side signature/decrypt/replay checks), so actor identity is
 * trusted; everything else (binding scope, conversation match, expiry,
 * consume-once, allowed actions, principal registry) is enforced here.
 *
 * Modes (`larkStrictCallbackAuthorization` flag):
 *   - "off"     → legacy bit-for-bit behavior, decision is always allow.
 *   - "audit"   → all checks run; would-deny outcomes are audited and counted
 *                 by the caller but the callback still executes. A migration
 *                 aid, not a resting state: `consume` is never minted here, so
 *                 stale re-clicks still re-grant.
 *   - "enforce" → denials block execution and consume-once is enforced. The
 *                 default.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import type {
  CallbackActorScope,
  ConnectorCallbackBindingKind,
  ConnectorCallbackBindingRow,
  ConnectorCallbackEvent,
} from "@cognia/plugin-contract/types/connectors/interaction"
import {
  parseConversationKey,
  type ConversationDeliveryTarget,
} from "@cognia/plugin-contract/types/connectors/event"
import type { enqueueGoverned as EnqueueOutboundFn } from "@/lib/connectors/delivery-gateway"
import { getDb } from "@/lib/db/schema"
import { getLarkStrictCallbackAuthorizationMode } from "./feature-flags"
import { hashOpenId, resolveConnectorPrincipal } from "./principal/resolve"
import { samePersonForHost } from "@/lib/execution/personal-visibility"
import { safeStableActivityId } from "@/lib/execution/run-activity"
import type { ExecutionRunBinding } from "@cognia/plugin-contract/types/execution/run"

export type CallbackDenyReason =
  | "principal_unbound"
  | "principal_disabled"
  | "tenant_disabled"
  | "cross_account"
  | "adapter_mismatch"
  | "conversation_mismatch"
  | "binding_expired"
  | "binding_consumed"
  | "action_not_allowed"
  | "actor_forbidden"
  | "run_conversation_mismatch"

export type CallbackKindClass = "run_control" | "generic" | ConnectorCallbackBindingKind

export type CallbackAuthorizationMode = "off" | "audit" | "enforce"

export interface AuthorizeCallbackInput {
  event: ConnectorCallbackEvent
  binding?: ConnectorCallbackBindingRow
  adapterRow: AdapterInstanceRow | undefined
  resolvedConversationKey: string | null
  kindClass: CallbackKindClass
  /** For kindClass "run_control": the self-describing payload runId. */
  runId?: string
  now?: number
}

export type AuthorizeCallbackDecision =
  | {
      allowed: true
      mode: CallbackAuthorizationMode
      /** Present for consume-once kinds in enforce mode; call before dispatch. */
      consume?: (receipt?: {
        deliveryTarget?: ConversationDeliveryTarget
        originatingMessageId?: string
      }) => Promise<void>
    }
  | {
      allowed: false
      mode: "audit" | "enforce"
      reason: CallbackDenyReason
      /** Audit-safe fields: actor hash + scope facts, never payloads/tokens. */
      auditFields: Record<string, unknown>
    }

/** Kinds whose binding must activate at most once. */
const CONSUME_ONCE_KINDS = new Set<ConnectorCallbackBindingKind>([
  "wf_approve",
  "wf_cancel",
  "wf_fanout_approve",
  "wf_fanout_cancel",
  "tool_approve",
  // A plan gate is answered once per revision. A re-plan mints a new binding,
  // so consuming here is what stops a stale press on the previous revision
  // from answering the plan that replaced it.
  "plan_approve",
  "skill_invoke",
  "personal_disclosure",
])

/**
 * The user-controlled action signal of the click, normalized so
 * `allowedActions` can be checked against it. Empty when the platform event
 * carries no explicit value (the check is skipped then — actor scope is the
 * primary protection; this one hardens against value tampering).
 */
export function normalizeRequestedAction(event: ConnectorCallbackEvent): string {
  const payloadAction = typeof event.payload?.action === "string" ? event.payload.action : ""
  const raw = payloadAction || event.value || ""
  const lowered = raw.toLowerCase()
  if (lowered === "dismiss" || event.actionType === "dismiss") return "cancel"
  return lowered
}

function operatorIdsOf(adapterRow: AdapterInstanceRow | undefined): string[] {
  const configured = adapterRow?.settings.runOperatorUserIds
  return Array.isArray(configured)
    ? configured.filter((value): value is string => typeof value === "string")
    : []
}

function actorIdOf(event: ConnectorCallbackEvent): string {
  return event.user.remoteUserId || event.user.id
}

function bindingSecuritySnapshot(binding: ConnectorCallbackBindingRow): string {
  return JSON.stringify({
    adapterId: binding.adapterId,
    actionId: binding.actionId,
    kind: binding.kind,
    surfaceId: binding.surfaceId,
    conversationKey: binding.conversationKey,
    accountId: binding.accountId,
    actorScope: binding.actorScope,
    allowedActions: binding.allowedActions,
    payload: binding.payload,
    expiresAt: binding.expiresAt,
  })
}

export async function consumeCallbackBindingAtomically(
  binding: ConnectorCallbackBindingRow,
  now: number,
  workflowDecision?: {
    decision: "approve" | "cancel"
    deliveryTarget?: ConversationDeliveryTarget
    originatingMessageId?: string
  }
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.connectorCallbackBindings, async () => {
    const current = await db.connectorCallbackBindings.get(binding.id)
    if (
      !current ||
      current.consumedAt !== undefined ||
      (current.expiresAt !== undefined && current.expiresAt <= now) ||
      bindingSecuritySnapshot(current) !== bindingSecuritySnapshot(binding)
    ) {
      throw new Error("CALLBACK_BINDING_ALREADY_CONSUMED_OR_CHANGED")
    }
    const isWorkflow =
      binding.kind === "wf_approve" ||
      binding.kind === "wf_cancel" ||
      binding.kind === "wf_fanout_approve" ||
      binding.kind === "wf_fanout_cancel"
    const isCancelKind = binding.kind === "wf_cancel" || binding.kind === "wf_fanout_cancel"
    const updated = await db.connectorCallbackBindings.update(binding.id, {
      consumedAt: now,
      ...(isWorkflow
        ? {
            workflowDispatch: {
              status: "pending" as const,
              decision:
                workflowDecision?.decision ??
                (isCancelKind ? ("cancel" as const) : ("approve" as const)),
              acceptedAt: now,
              ...(workflowDecision?.deliveryTarget
                ? { deliveryTarget: workflowDecision.deliveryTarget }
                : {}),
              ...(workflowDecision?.originatingMessageId
                ? { originatingMessageId: workflowDecision.originatingMessageId }
                : {}),
            } as NonNullable<ConnectorCallbackBindingRow["workflowDispatch"]>,
          }
        : {}),
    })
    if (updated !== 1) throw new Error("CALLBACK_BINDING_ALREADY_CONSUMED_OR_CHANGED")
    // All choices on one approval card represent the same single decision.
    await db.connectorCallbackBindings
      .where("adapterId")
      .equals(binding.adapterId)
      .filter((row) => row.surfaceId === binding.surfaceId && CONSUME_ONCE_KINDS.has(row.kind))
      .modify({ consumedAt: now })
  })
}

interface ParsedKeyParts {
  platform: string
  adapterId: string
  remoteChatId: string
  threadId?: string
}

function tryParseKey(key: string): ParsedKeyParts | null {
  try {
    return parseConversationKey(key)
  } catch {
    return null
  }
}

/**
 * Chat-level conversation match. Lark card callbacks are chat-scoped (no
 * thread suffix) while bindings written inside a topic carry one — so the
 * threadId only participates when BOTH sides have it.
 */
function conversationMatches(bindingKey: string, eventKey: string): boolean {
  if (bindingKey === eventKey) return true
  const a = tryParseKey(bindingKey)
  const b = tryParseKey(eventKey)
  if (!a || !b) return false
  if (a.platform !== b.platform || a.adapterId !== b.adapterId) return false
  if (a.remoteChatId !== b.remoteChatId) return false
  if (a.threadId && b.threadId && a.threadId !== b.threadId) return false
  return true
}

/**
 * Resolve the Host-owned `ExecutionRunBinding` backing a run-control card.
 * Matches both the canonical `runId` and its display-hashed `safeStableActivityId`
 * form so long run IDs truncated by CardKit/A2UI still authenticate and map back
 * to their real canonical `runId`.
 */
export async function resolveHostRunControlBinding(
  event: ConnectorCallbackEvent,
  runId: string
): Promise<ExecutionRunBinding | undefined> {
  if (!event.originatingMessageId || !event.conversationKey || !runId) return undefined
  const parsed = tryParseKey(event.conversationKey)
  if (!parsed) return undefined
  const prefixedMessageId = ["slack", "telegram", "discord"].includes(event.platform)
    ? `${parsed.remoteChatId}:${event.originatingMessageId}`
    : undefined
  const matchesCard = (row: ExecutionRunBinding) =>
    row.adapterId === event.adapterId &&
    row.status !== "disabled" &&
    Boolean(row.platformMessageId) &&
    (row.platformMessageId === event.originatingMessageId ||
      row.platformMessageId === prefixedMessageId) &&
    conversationMatches(row.conversationKey, event.conversationKey!)

  const direct = await getDb().executionRunBindings.where("runId").equals(runId).toArray()
  const directMatch = direct.find(matchesCard)
  if (directMatch) return directMatch

  const byAdapter = await getDb()
    .executionRunBindings.where("adapterId")
    .equals(event.adapterId)
    .toArray()
  return byAdapter.find(
    (row) => matchesCard(row) && (row.runId === runId || safeStableActivityId(row.runId) === runId)
  )
}

/** A signed platform envelope proves the clicker, not who authored the card. */
export async function isHostRunControlCard(
  event: ConnectorCallbackEvent,
  runId: string
): Promise<boolean> {
  return (await resolveHostRunControlBinding(event, runId)) !== undefined
}

/** Resolve a chat-only Feishu callback using the exact persisted card receipt.
 * Never infer a topic from the caller's action payload or a matching group alone.
 */
export async function resolveLarkCallbackConversation(
  event: ConnectorCallbackEvent,
  runId?: string,
  binding?: ConnectorCallbackBindingRow
): Promise<string | undefined> {
  if (event.platform !== "lark" || !event.originatingMessageId || !event.conversationKey)
    return undefined
  if (runId) {
    const matchedBinding = await resolveHostRunControlBinding(event, runId)
    if (matchedBinding) return matchedBinding.conversationKey
    const rows = await getDb().executionRunBindings.where("runId").equals(runId).toArray()
    const match = rows.find(
      (row) =>
        row.adapterId === event.adapterId &&
        row.platformMessageId === event.originatingMessageId &&
        conversationMatches(row.conversationKey, event.conversationKey!)
    )
    return match?.conversationKey
  }
  if (
    binding?.conversationKey &&
    conversationMatches(binding.conversationKey, event.conversationKey)
  ) {
    const receipt = await getDb()
      .outboundQueue.where("conversationKey")
      .equals(binding.conversationKey)
      .filter(
        (row) =>
          row.adapterId === event.adapterId && row.platformMessageId === event.originatingMessageId
      )
      .first()
    if (receipt) return binding.conversationKey
  }
  return undefined
}

/**
 * Deterministic actor scope for rows written before this guard existed.
 * wf_approve/wf_cancel payloads already carry the triggering initiator, so
 * they get real initiator scoping; every other legacy kind falls back to
 * conversation scope — the pre-guard behavior — and ages out with the
 * 30-day binding TTL. help/welcome surfaces are anyone-clickable by design.
 */
function legacyActorScope(binding: ConnectorCallbackBindingRow): CallbackActorScope {
  if (binding.kind === "wf_approve" || binding.kind === "wf_cancel") {
    const initiator = (
      binding.payload?.triggeredFrom as { initiator?: { remoteUserId?: string } } | undefined
    )?.initiator?.remoteUserId
    if (typeof initiator === "string" && initiator.length > 0) {
      return { mode: "initiator", allowedUserIds: [initiator] }
    }
  }
  if (binding.kind === "help_quick_command") return { mode: "anyone" }
  return { mode: "conversation" }
}

export async function actorScopeSatisfied(
  scope: CallbackActorScope,
  event: ConnectorCallbackEvent,
  operatorIds: string[],
  conversationMatched: boolean
): Promise<boolean> {
  const actorId = actorIdOf(event)
  switch (scope.mode) {
    case "marked-person": {
      if (!event.user.remoteUserId || !scope.persons.length) return false
      const host = await personalSinkHost.readHostPersonContext()
      const actor = {
        kind: "platform" as const,
        platform: event.platform,
        adapterId: event.adapterId,
        remoteUserId: event.user.remoteUserId,
      }
      return scope.persons.every((person) => samePersonForHost(actor, person, host))
    }
    case "anyone":
      return true
    case "conversation":
      return conversationMatched
    case "initiator":
    case "operators": {
      const allowed = new Set([...(scope.allowedUserIds ?? []), ...operatorIds])
      return allowed.has(actorId)
    }
  }
}

export async function authorizeConnectorCallback(
  input: AuthorizeCallbackInput
): Promise<AuthorizeCallbackDecision> {
  const mode =
    input.binding?.kind === "personal_disclosure" ||
    input.binding?.actorScope?.mode === "marked-person"
      ? "enforce"
      : getLarkStrictCallbackAuthorizationMode(input.adapterRow)
  if (mode === "off") return { allowed: true, mode }

  const now = input.now ?? Date.now()
  const { event, binding } = input
  const actorId = actorIdOf(event)
  const baseFields = async (): Promise<Record<string, unknown>> => ({
    actorHash: await hashOpenId(actorId),
    kindClass: input.kindClass,
    ...(binding ? { bindingId: binding.id } : {}),
    ...(binding?.actorScope ? {} : binding ? { legacyActorScope: true } : {}),
  })
  const deny = async (reason: CallbackDenyReason): Promise<AuthorizeCallbackDecision> => ({
    allowed: false,
    mode,
    reason,
    auditFields: await baseFields(),
  })

  // 1. Adapter match (defense in depth — the [adapterId+actionId] lookup
  //    already implies it for bindings resolved by this bus instance).
  if (binding && binding.adapterId !== event.adapterId) return deny("adapter_mismatch")

  // 2. Expiry re-check: resolveCallbackBinding enforces it at read time, but
  //    a caller passing a stale row must not bypass the guard.
  if (binding?.expiresAt !== undefined && binding.expiresAt <= now) {
    return deny("binding_expired")
  }

  // 3. Consume-once: a stale re-click of an already-activated approval /
  //    skill confirmation is an idempotent deny, closing the real gap where
  //    a second "Allow for session" click silently re-granted the bypass.
  if (binding && CONSUME_ONCE_KINDS.has(binding.kind) && binding.consumedAt !== undefined) {
    return deny("binding_consumed")
  }

  // 4. A bound callback needs conversation evidence on both sides. Unbound
  // run controls have their own durable conversation check below.
  const conversationMatched =
    !binding ||
    Boolean(
      binding.conversationKey &&
      event.conversationKey &&
      conversationMatches(binding.conversationKey, event.conversationKey)
    )
  if (!conversationMatched) return deny("conversation_mismatch")

  // 5. Principal registry (Lark + larkPrincipalRegistry on; otherwise the
  //    resolver reports "legacy" and the check is skipped).
  const principalResolution = await resolveConnectorPrincipal({
    platform: event.platform,
    adapterRow: input.adapterRow ?? { settings: {} },
    remoteUserId: actorId,
    identityScope: event.identityScope,
  })
  if (principalResolution.status !== "legacy" && principalResolution.status !== "resolved") {
    const reason: CallbackDenyReason =
      principalResolution.status === "unbound"
        ? "principal_unbound"
        : principalResolution.status === "principal_disabled"
          ? "principal_disabled"
          : principalResolution.status === "tenant_disabled"
            ? "tenant_disabled"
            : "cross_account"
    return deny(reason)
  }

  // 6. Allowed actions (only when the binding declares them AND the event
  //    carries an explicit action signal).
  const requestedAction = normalizeRequestedAction(event)
  if (
    binding?.allowedActions &&
    requestedAction &&
    !binding.allowedActions.includes(requestedAction)
  ) {
    return deny("action_not_allowed")
  }

  // 7. Actor scope.
  if (binding) {
    const scope = binding.actorScope ?? legacyActorScope(binding)
    const operatorIds = operatorIdsOf(input.adapterRow)
    if (!(await actorScopeSatisfied(scope, event, operatorIds, conversationMatched))) {
      return deny("actor_forbidden")
    }
  }

  // 8. run_control extra: the callback's conversation must actually be bound
  //    to the run it claims to control. Initiator/operator/revision checks
  //    stay delegated to `executeRunControlCommand` — no duplication here.
  if (input.kindClass === "run_control" && input.runId && event.conversationKey) {
    const bindings = await getDb()
      .executionRunBindings.where("conversationKey")
      .equals(event.conversationKey)
      .toArray()
    const bound = bindings.some(
      (row) => row.runId === input.runId && row.adapterId === event.adapterId
    )
    if (!bound) return deny("run_conversation_mismatch")
  }

  const decision: AuthorizeCallbackDecision = { allowed: true, mode }
  if (mode === "enforce" && binding && CONSUME_ONCE_KINDS.has(binding.kind)) {
    decision.consume = async (receipt) => {
      await consumeCallbackBindingAtomically(binding, now, {
        decision:
          binding.kind === "wf_cancel" ||
          binding.kind === "wf_fanout_cancel" ||
          normalizeRequestedAction(event) === "cancel"
            ? "cancel"
            : "approve",
        ...(receipt?.deliveryTarget ? { deliveryTarget: receipt.deliveryTarget } : {}),
        ...(receipt?.originatingMessageId
          ? { originatingMessageId: receipt.originatingMessageId }
          : {}),
      })
    }
  }
  return decision
}

/**
 * Bilingual explanation for every terminal deny reason.
 *
 * Only `actor_forbidden` used to get one, so the other ten reasons produced a
 * button that did nothing at all — indistinguishable from a broken bot. An
 * expired or already-used card is a normal, explainable outcome and says so.
 */
const DENY_NOTICE: Record<CallbackDenyReason, string> = {
  actor_forbidden: [
    "You are not authorized to act on this card — only the requester or a configured operator can.",
    "你没有权限操作此卡片——仅发起人或已配置的操作员可以。",
  ].join("\n"),
  binding_consumed: [
    "This action was already taken — a card button works only once.",
    "该操作已执行过——卡片按钮仅可使用一次。",
  ].join("\n"),
  binding_expired: [
    "This card has expired. Ask the assistant to send a fresh one.",
    "此卡片已过期，请让助手重新发送。",
  ].join("\n"),
  action_not_allowed: ["That action isn't available on this card.", "此卡片不支持该操作。"].join(
    "\n"
  ),
  conversation_mismatch: [
    "This card belongs to another conversation and can't be used here.",
    "此卡片属于其他会话，无法在这里使用。",
  ].join("\n"),
  run_conversation_mismatch: [
    "This card belongs to another conversation and can't be used here.",
    "此卡片属于其他会话，无法在这里使用。",
  ].join("\n"),
  adapter_mismatch: [
    "This card belongs to another bot and can't be used here.",
    "此卡片属于其他机器人，无法在这里使用。",
  ].join("\n"),
  principal_unbound: [
    "Your Feishu account is not linked to Cognia yet. Ask your administrator to complete the binding.",
    "你的飞书账号尚未关联 Cognia，请联系管理员完成绑定。",
  ].join("\n"),
  principal_disabled: [
    "Your Cognia access has been disabled. Contact your administrator.",
    "你的 Cognia 访问权限已被停用，请联系管理员。",
  ].join("\n"),
  tenant_disabled: [
    "Cognia is disabled for this workspace. Contact your administrator.",
    "当前工作区的 Cognia 已停用，请联系管理员。",
  ].join("\n"),
  cross_account: [
    "This workspace is served by a different Cognia account. Contact your administrator.",
    "该工作区由另一个 Cognia 账号服务，请联系管理员。",
  ].join("\n"),
}

/**
 * Throttled bilingual denial notice for enforce mode — the clicker gets one
 * explanation instead of a silently dead button, and the outbound idempotency
 * key caps redelivery storms to one notice.
 */
export async function notifyCallbackDenied(
  event: ConnectorCallbackEvent,
  conversationKey: string,
  reason: CallbackDenyReason = "actor_forbidden",
  overrides: { enqueue?: typeof EnqueueOutboundFn } = {}
): Promise<void> {
  const enqueue =
    overrides.enqueue ?? (await import("@/lib/connectors/delivery-gateway")).enqueueGoverned
  const text = DENY_NOTICE[reason] ?? DENY_NOTICE.actor_forbidden
  const parsed = tryParseKey(conversationKey)
  await enqueue({
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
    adapterId: event.adapterId,
    conversationKey,
    request: {
      ...(event.deliveryTarget ? { deliveryTarget: event.deliveryTarget } : {}),
      conversationRef: event.deliveryTarget?.conversationRef ?? {
        platform: event.platform,
        adapterId: event.adapterId,
        channelId: parsed?.remoteChatId ?? conversationKey,
        ...(parsed?.threadId
          ? {
              threadTs: parsed.threadId,
              ...(event.platform === "lark" && event.originatingMessageId
                ? { threadId: parsed.threadId, threadRootMessageId: event.originatingMessageId }
                : {}),
            }
          : {}),
      },
      segments: [{ type: "text", text }],
      metadata: { idempotencyKey: `cb-denied:${event.triggerId}` },
    },
    source: "ai-run",
    authorization: {
      kind: "system-notice",
      inboundConversationKey: event.conversationKey ?? conversationKey,
    },
  }).catch(() => undefined)
}

const RUN_CONTROL_REJECT_NOTICE: Record<string, string> = {
  invalid_command: [
    "The control request was invalid (for example, steer text was empty) and was not applied.",
    "该操作参数无效（例如调整内容为空），未生效。",
  ].join("\n"),
  forbidden: ["You are not allowed to control this run.", "你没有权限操作此次运行。"].join("\n"),
  revision_conflict: [
    "This run card is out of date — the action was not applied. Please use the latest card.",
    "当前运行卡片已过期，操作未生效，请使用最新卡片重试。",
  ].join("\n"),
  interrupt_resolved: [
    "This approval or prompt was already handled.",
    "该审批或确认已处理完成，无需重复操作。",
  ].join("\n"),
  interrupt_not_found: [
    "This approval or prompt is no longer pending.",
    "该审批或确认已失效。",
  ].join("\n"),
  interrupt_stale: ["This approval or prompt has expired.", "该审批或确认已过期。"].join("\n"),
  steer_degraded: [
    "Live steering is temporarily unavailable for this run; send a follow-up message instead.",
    "当前运行暂无法实时调整，请直接发送一条补充消息。",
  ].join("\n"),
  source_rejected: [
    "This run can no longer accept that action (it may have already finished).",
    "当前运行已无法接受该操作（可能已结束）。",
  ].join("\n"),
  run_not_found: ["The target run could not be found.", "未找到对应的运行记录，操作未生效。"].join(
    "\n"
  ),
  unsupported: ["This run does not support the requested action.", "当前运行不支持该操作。"].join(
    "\n"
  ),
  already_retried: [
    "This run was already retried — follow the replacement run card instead.",
    "此次运行已重试过，请查看新的运行卡片。",
  ].join("\n"),
}

/**
 * Notify the conversation when an asynchronously executed run-control callback
 * returns `{ accepted: false, reason }` so users never see a silent failure.
 */
export async function notifyRunControlRejected(
  event: ConnectorCallbackEvent,
  conversationKey: string,
  reason = "source_rejected",
  overrides: { enqueue?: typeof EnqueueOutboundFn } = {}
): Promise<void> {
  const text =
    RUN_CONTROL_REJECT_NOTICE[reason] ??
    [
      "The control was not accepted. View the latest run status and try again.",
      "操作未被接受，请查看最新运行状态后重试。",
    ].join("\n")
  await enqueueCallbackNotice(
    event,
    conversationKey,
    text,
    `cb-run-rejected:${event.triggerId}`,
    overrides
  )
}

/** Why a click on a card did not come to an end; the bus and the click's handler share it. */
export type UnfinishedClick =
  /** Nothing was done; the same click may be made again. */
  | "not_started"
  /** Nothing was done: the conversation has no chat the click could go on in. */
  | "session_missing"
  /** Nothing was done: what it would send to the model holds private information. */
  | "pii_blocked"
  /** It stopped after it had begun, so it is never run again by itself. */
  | "interrupted"

const UNFINISHED_CLICK_NOTICE: Readonly<Record<UnfinishedClick, string>> = {
  not_started: [
    "Your click could not be handled just now and nothing was changed. You can press it again.",
    "刚才的点击暂时没能处理，也没有做任何改动，可以再点一次。",
  ].join("\n"),
  session_missing: [
    "The chat this card belongs to no longer exists. Send a new message to start one.",
    "这张卡片所在的会话已经不在了，发一条新消息就可以重新开始。",
  ].join("\n"),
  pii_blocked: [
    "Your click was not handled: it would have sent private information to the model.",
    "刚才的点击没有处理：其中含有不能发给模型的隐私信息。",
  ].join("\n"),
  interrupted: [
    "Handling your click stopped part-way. It will not be run again on its own, so check what was done before you ask again.",
    "刚才的点击处理到一半停下了。为避免重复操作不会自动重做，请先确认已经做了什么，再决定要不要重来。",
  ].join("\n"),
}

/** Tell the conversation that a click it saw accepted did not come to an end. */
export async function notifyClickUnfinished(
  event: ConnectorCallbackEvent,
  conversationKey: string,
  why: UnfinishedClick,
  overrides: { enqueue?: typeof EnqueueOutboundFn } = {}
): Promise<void> {
  await enqueueCallbackNotice(
    event,
    conversationKey,
    UNFINISHED_CLICK_NOTICE[why],
    // A click that may be made again is told of each time; the others end once.
    why === "not_started" || why === "session_missing"
      ? `cb-unfinished:${event.triggerId}:${why}:${Date.now()}`
      : `cb-unfinished:${event.triggerId}:${why}`,
    overrides
  )
}

/** Answer a click with a fixed notice where it was made. Never throws. */
async function enqueueCallbackNotice(
  event: ConnectorCallbackEvent,
  conversationKey: string,
  text: string,
  idempotencyKey: string,
  overrides: { enqueue?: typeof EnqueueOutboundFn }
): Promise<void> {
  const enqueue =
    overrides.enqueue ?? (await import("@/lib/connectors/delivery-gateway")).enqueueGoverned
  const parsed = tryParseKey(conversationKey)
  await enqueue({
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
    adapterId: event.adapterId,
    conversationKey,
    request: {
      ...(event.deliveryTarget ? { deliveryTarget: event.deliveryTarget } : {}),
      conversationRef: event.deliveryTarget?.conversationRef ?? {
        platform: event.platform,
        adapterId: event.adapterId,
        channelId: parsed?.remoteChatId ?? conversationKey,
        ...(parsed?.threadId
          ? {
              threadTs: parsed.threadId,
              ...(event.platform === "lark" && event.originatingMessageId
                ? { threadId: parsed.threadId, threadRootMessageId: event.originatingMessageId }
                : {}),
            }
          : {}),
      },
      segments: [{ type: "text", text }],
      metadata: { idempotencyKey },
    },
    source: "ai-run",
    authorization: {
      kind: "system-notice",
      inboundConversationKey: event.conversationKey ?? conversationKey,
    },
  }).catch(() => undefined)
}
