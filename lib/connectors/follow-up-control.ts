import * as personalSinkHost from "@/lib/execution/personal-sink"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type {
  ExecutionRun,
  ExecutionRunBinding,
  RunControlAction,
  RunControlCommand,
} from "@cognia/plugin-contract/types/execution/run"
import { safeStableActivityId } from "@/lib/execution/run-activity"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"
import { getExecutionRun } from "@/lib/db/execution-runs"
import { enqueueGoverned as enqueueOutbound } from "@/lib/connectors/delivery-gateway"
import { connectorVendor } from "./vendor-contribution"
import { executeRunControlCommand, type RunControlResult } from "@/lib/execution/run-control"
import {
  matchFollowUpItem,
  buildFollowUpItems,
  type FollowUpMatch,
} from "@/lib/connectors/run-presentation/follow-up-items"

export interface FollowUpControlItem {
  action: RunControlAction | "status"
  content: string
  localizedContent: string
  /**
   * `"prefix"` items carry a payload: everything after the prefix is the
   * message. Absent means the original exact-label rule, which is what keeps a
   * bare "stop" from firing on an ordinary sentence.
   */
  match?: "exact" | "prefix"
  /** Set by the presentation layer when a pending interrupt owns the verbs. */
  interruptId?: string
}

export interface FollowUpControlRegistration {
  platformMessageId: string
  runId: string
  createdAt: number
  expiresAt: number
  items: FollowUpControlItem[]
}

export interface FollowUpControlDependencies {
  now(): number
  listBindings(conversationKey: string): Promise<ExecutionRunBinding[]>
  getRun(runId: string): Promise<ExecutionRun | undefined>
  execute(
    command: RunControlCommand,
    options: { operatorIds: string[] }
  ): Promise<RunControlResult | { accepted: boolean; reason?: string }>
  consume(binding: ExecutionRunBinding, consumedAt: number): Promise<void>
  enqueue: typeof enqueueOutbound
  /**
   * Whether `steer` follow-up verbs may inject into an active run. `false`
   * when the conversation was tightened to `silent` / `draft` / `store-only`,
   * so `steer: ...` falls through to normal mode routing while `stop` and
   * `status` remain operable.
   */
  allowSteer?: boolean
}

/**
 * The inbound job recovery reason a failed follow-up control dispatch leaves.
 * Stored on `connectorInboundJobs` rows, so its spelling (from when only Lark
 * cards carried follow-up controls) stays as written.
 */
export const FOLLOW_UP_CONTROL_RECOVERY_REASON = "lark_follow_up_control_failed"

export class LarkFollowUpControlDispatchError extends Error {
  /** Where the bus parks the inbound job, so a redelivery can run the control again. */
  readonly recoveryReason = FOLLOW_UP_CONTROL_RECOVERY_REASON

  constructor(cause: unknown) {
    super("A matched Lark follow-up control could not be dispatched", { cause })
    this.name = "LarkFollowUpControlDispatchError"
  }
}

function registration(binding: ExecutionRunBinding): FollowUpControlRegistration | undefined {
  const value = binding.presentationState?.followUpControl
  if (!value || typeof value !== "object") return undefined
  const candidate = value as Partial<FollowUpControlRegistration>
  if (
    typeof candidate.platformMessageId !== "string" ||
    typeof candidate.runId !== "string" ||
    typeof candidate.createdAt !== "number" ||
    typeof candidate.expiresAt !== "number" ||
    !Array.isArray(candidate.items)
  ) {
    return undefined
  }
  const items = candidate.items.filter(
    (item): item is FollowUpControlItem =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as FollowUpControlItem).action === "string" &&
      typeof (item as FollowUpControlItem).content === "string" &&
      typeof (item as FollowUpControlItem).localizedContent === "string"
  )
  return { ...candidate, items } as FollowUpControlRegistration
}

function statusText(run: ExecutionRun, zh: boolean): string {
  const snapshot = run.latestSnapshot
  const status = snapshot?.status ?? run.status
  const progress = snapshot?.progress
  const progressText = progress?.trustworthy
    ? `${progress.completed}/${progress.total}`
    : String(progress?.completed ?? 0)
  return zh
    ? `${run.title}：${status}，进度 ${progressText}，修订 ${run.currentRevision}`
    : `${run.title}: ${status}, progress ${progressText}, revision ${run.currentRevision}`
}

async function reply(
  deps: FollowUpControlDependencies,
  event: NormalizedInboundEvent,
  text: string,
  suffix: string,
  personalContext: personalSinkHost.PersonalSinkContext
): Promise<void> {
  await deps.enqueue({
    personalContext: personalContext,
    adapterId: event.adapterId,
    conversationKey: event.conversationKey,
    request: {
      conversationRef: event.conversationRef,
      segments: [{ type: "text", text }],
      metadata: { idempotencyKey: `run-follow-up:${event.messageId}:${suffix}` },
    },
    source: "ai-run",
    authorization: { kind: "system-notice", inboundConversationKey: event.conversationKey },
  })
}

/**
 * Consume a run-control follow-up that arrives as an ordinary user message.
 *
 * Named for Feishu because Feishu's P2P follow-up bubbles are what it was
 * built for, but nothing below the old platform gate was Feishu-specific: it
 * reads bindings by `conversationKey`, matches against the durable
 * presentation registration, checks `snapshot.allowedActions`, and calls the
 * shared execution-control gate. The gate meant run control existed on exactly
 * one of twelve platforms, and only in direct chats — everywhere else a person
 * watching a delegated run had no way to stop it from the thread they were
 * watching it in.
 *
 * `followUpBubbles` stays the RENDERING switch: a platform without bubbles
 * still gets the verbs printed as text, and typing one back works.
 *
 * Parent group chats are still excluded; managed Feishu threads are explicit
 * run conversations and share the direct-chat controls. A bare word like "stop" is a plausible thing
 * to say in a group for reasons that have nothing to do with a run, and the
 * registration match is by exact label — in a direct chat that is unambiguous,
 * in a group it is not. Groups keep the card buttons, which carry an explicit
 * action id.
 */
export async function maybeHandleRunControlFollowUp(
  event: NormalizedInboundEvent,
  adapterRow: AdapterInstanceRow,
  overrides: Partial<FollowUpControlDependencies> = {}
): Promise<boolean> {
  if (
    event.channel.kind !== "private" &&
    !(event.channel.kind === "thread" && event.channelData?.larkManagedThread === true)
  )
    return false
  if (event.kind && event.kind !== "create") return false

  const deps: FollowUpControlDependencies = {
    now: Date.now,
    listBindings: (conversationKey) =>
      getDb().executionRunBindings.where("conversationKey").equals(conversationKey).toArray(),
    getRun: getExecutionRun,
    execute: executeRunControlCommand,
    consume: async (binding, consumedAt) => {
      await getDb().executionRunBindings.update(binding.id, {
        presentationState: {
          ...binding.presentationState,
          followUpControl: undefined,
          followUpControlConsumedAt: consumedAt,
        },
        updatedAt: consumedAt,
      })
    },
    enqueue: enqueueOutbound,
    ...overrides,
  }
  const now = deps.now()
  const rawText = event.plainText.trim()
  const token = /^\[run:([^\]\s]+)\]\s+([\s\S]+)$/.exec(rawText)
  let selectedRunId: string | undefined
  if (token) {
    try {
      selectedRunId = decodeURIComponent(token[1])
    } catch {
      return false
    }
  }
  const text = token?.[2].trim() ?? rawText
  const bindings = (await deps.listBindings(event.conversationKey))
    .filter(
      (binding) =>
        binding.adapterId === event.adapterId &&
        (binding.status === "active" || binding.status === "degraded")
    )
    .sort((left, right) => right.updatedAt - left.updatedAt)

  const candidates: Array<{
    binding: ExecutionRunBinding
    matched: FollowUpMatch
  }> = []
  for (const binding of bindings) {
    if (selectedRunId && binding.runId !== selectedRunId) continue
    if (binding.presentationState?.replyStreamKey) {
      if (
        !connectorVendor(event.platform)?.reply?.acceptsStreamControl?.(event.conversationRef) ||
        binding.recipientUserId !== event.sender.remoteUserId ||
        event.replyTo
      )
        continue
      const stop = /^\/?(stop|cancel|停止|取消)$/i.test(text)
      if (!stop && text !== "View status" && text !== "查看状态") continue
      const snapshot = (await deps.getRun(binding.runId))?.latestSnapshot
      if (!snapshot || ["completed", "cancelled", "failed"].includes(snapshot.status)) continue
      // A typed stop does not share the two-button presentation limit.
      const items = buildFollowUpItems({
        ...snapshot,
        allowedActions: snapshot.allowedActions.filter((action) => action === "stop"),
      })
      const matched = matchFollowUpItem(items, stop ? "Stop" : text)
      if (matched) candidates.push({ binding, matched })
      continue
    }
    if (!binding.platformMessageId) continue
    const followUp = registration(binding)
    if (!followUp || followUp.expiresAt < now) continue
    if (followUp.runId !== binding.runId) continue
    if (binding.platformMessageId !== followUp.platformMessageId) continue
    if (event.replyTo && event.replyTo.messageId !== followUp.platformMessageId) continue
    const matched = matchFollowUpItem(followUp.items, text)
    if (!matched) continue
    if (matched.item.action === "steer" && deps.allowSteer === false) continue
    if (!candidates.some((candidate) => candidate.binding.runId === followUp.runId)) {
      candidates.push({ binding, matched })
    }
  }
  if (candidates.length > 1) {
    const zh =
      /[\u4e00-\u9fff]/.test(text) ||
      candidates.some(({ binding }) => binding.locale?.startsWith("zh"))
    const choices = candidates.map(
      ({ binding }) => `${binding.runId}: [run:${encodeURIComponent(binding.runId)}] ${text}`
    )
    await reply(
      deps,
      event,
      (zh
        ? "有多个任务可以接收此操作。请回复对应任务的消息，或发送以下完整指令之一：\n"
        : "More than one task can receive this control. Reply to its message, or send one complete command below:\n") +
        choices.join("\n"),
      "choose-run",
      personalSinkHost.explicitHostPersonalSinkContext("fixed-notice")
    )
    return true
  }
  if (selectedRunId && candidates.length === 0) {
    await reply(
      deps,
      event,
      /[\u4e00-\u9fff]/.test(text)
        ? "目标任务或操作已失效，请查看最新任务消息。"
        : "The selected task or control is no longer available. Check its latest message.",
      "unknown-run",
      personalSinkHost.explicitHostPersonalSinkContext("fixed-notice")
    )
    return true
  }
  for (const { binding, matched } of candidates) {
    const { item, steerMessage } = matched

    try {
      // A prefix verb keeps its registration: buttons are one-shot, but a
      // person redirecting work in flight says several things over one run.
      const run = await deps.getRun(binding.runId)
      if (!run) return true
      const zh =
        /^\/?(停止|取消)$/.test(text) ||
        text === item.localizedContent ||
        text.startsWith(item.localizedContent) ||
        binding.locale?.toLowerCase().startsWith("zh")
      if (item.action === "status") {
        await reply(deps, event, statusText(run, Boolean(zh)), "status", { executionRunId: run.id })
        return true
      }

      const snapshot = run.latestSnapshot
      const pendingInterruptId = snapshot?.pendingInterrupt?.id
      const interruptMatches =
        !item.interruptId ||
        (Boolean(pendingInterruptId) &&
          (item.interruptId === pendingInterruptId ||
            item.interruptId === safeStableActivityId(pendingInterruptId!)))
      if (!snapshot?.allowedActions.includes(item.action) || !interruptMatches) {
        await reply(
          deps,
          event,
          zh
            ? "该操作已失效，请查看最新运行状态。"
            : "That action is no longer available. View the latest run status.",
          "stale",
          personalSinkHost.explicitHostPersonalSinkContext("fixed-notice")
        )
        return true
      }
      const configured = adapterRow.settings.runOperatorUserIds
      const operatorIds = Array.isArray(configured)
        ? configured.filter((value): value is string => typeof value === "string")
        : []
      const result = await deps.execute(
        {
          runId: run.id,
          action: item.action,
          idempotencyKey: `run-follow-up:${event.messageId}`,
          expectedRevision: run.currentRevision,
          actor: {
            platformIdentityId: event.sender.id,
            remoteUserId: event.sender.remoteUserId,
            displayName: event.sender.displayName,
          },
          ...(snapshot.pendingInterrupt ? { interruptId: snapshot.pendingInterrupt.id } : {}),
          ...(steerMessage ? { steerMessage } : {}),
        },
        { operatorIds }
      )
      if (!result.accepted) {
        // A degraded steer is not a refusal: the run kind CAN steer, it just
        // could not right now, and the user's text is intact. Returning false
        // hands the message back to the ordinary inbound pipeline, which
        // queues it as a turn — so a correction is never silently dropped and
        // never sent twice.
        if (result.reason === "steer_degraded") return false
        await reply(
          deps,
          event,
          zh
            ? "操作未被接受，请查看最新运行状态或联系操作员。"
            : "The control was not accepted. View the latest status or contact an operator.",
          `rejected:${result.reason ?? "unknown"}`,
          personalSinkHost.explicitHostPersonalSinkContext("fixed-notice")
        )
      } else if (binding.presentationState?.replyStreamKey) {
        await reply(
          deps,
          event,
          zh ? "已接受停止请求。" : "Stop request accepted.",
          "stopped",
          personalSinkHost.explicitHostPersonalSinkContext("fixed-notice")
        )
      } else if (matched.consumes) {
        // A failed dispatch or refused actor must not consume another
        // person's control. Retries reuse the inbound idempotency key.
        await deps.consume(binding, now)
      }
      return true
    } catch (error) {
      throw new LarkFollowUpControlDispatchError(error)
    }
  }
  return false
}
