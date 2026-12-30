/**
 * The one list of what waits on the person (`/inbox/needs-me`), built from
 * every queue that holds such things. Pure: `responsibility-feed.ts` reads the
 * queues and says which of them answered.
 *
 *  1. `outbound_draft`     — pending `connectorDrafts` awaiting send approval
 *  2. `hitl_approval`      — live & durable asks (`AttentionItem`s) and the paired Host's approvals
 *  3. `sla_overdue`        — conversations past `nextResponseDueAt`
 *  4. `blocked_commitment` — stalled inbound jobs (`recovery_required`), approvals
 *                            whose steps did not all work, stalled goals, failed
 *                            `scheduledTasks`, and board tasks whose dependency
 *                            can no longer finish
 *  5. `delivery_unknown`   — sent messages nobody knows the fate of
 *  6. `result_verdict`     — results of an issue or a board task to accept or reject
 *  7. `radar_suggestion`   — Radar suggestions to decide on, or whose task did not start
 */

import { followUpStallsAt, hasUnfinishedFollowUp } from "@/lib/connectors/draft-follow-up"
import type { InboundRecoveryJob } from "@/lib/connectors/inbound-recovery"
import type {
  ConnectorDraftRow,
  ConversationOverrideRow,
  OutboundJobRow,
} from "@/lib/db/connector-types"
import type { DBScheduledTask } from "@/lib/db/scheduled-task-types"
import { runApprovalOutbound } from "@/lib/execution/run-approval-outbound"
import { isInterruptExpired } from "@/lib/execution/run-status"
import {
  RUN_APPROVAL_DETAIL_MAX_CHARS,
  type RunApprovalSummary,
} from "@/lib/execution/run-approvals"
import { outboundGrantableForRequest } from "@/lib/policy/action-review/policy"
import type { OpenRadarSuggestion } from "@/lib/radar/suggestions"
import type { PendingApproval } from "@/lib/workflow/runtime/approval-registry"
import type { WorkflowHumanInputRequest } from "@/types/workflow/human-input"
import type { ScheduledTask } from "@/types/scheduler"
import { segmentsToPlainText } from "@cognia/plugin-contract/types/connectors/segment"
import type { Goal } from "@cognia/plugin-contract/types/goal"
import { awaitsApproval, taskUpdatedAt, type StuckAgentTask } from "@/lib/db/obligations"
import type { WaitingResult } from "@/lib/issues/waiting-results"
import type { AttentionItem } from "@/lib/attention/types"

export type ResponsibilityKind =
  | "outbound_draft"
  | "hitl_approval"
  | "sla_overdue"
  | "blocked_commitment"
  | "delivery_unknown"
  | "result_verdict"
  | "radar_suggestion"

export type ResponsibilityPriority = "urgent" | "high" | "normal"

export type FailedTask = DBScheduledTask | ScheduledTask

/** A form a workflow waits on, assigned to this device. */
export type WorkflowForm = Pick<
  WorkflowHumanInputRequest,
  "id" | "runId" | "workflowId" | "title" | "message" | "createdAt" | "expiresAt"
> & {
  /** This device answered; the form waits for someone else. */
  responded?: boolean
}

interface ResponsibilityBase {
  id: string
  priority: ResponsibilityPriority
  title: string
  subtitle?: string
  createdAt: number
  dueAt?: number
}

export type PersonalResponsibilityItem = ResponsibilityBase &
  (
    | {
        kind: "outbound_draft"
        conversationKey: string
        sessionId: string
        draft: ConnectorDraftRow
      }
    | {
        kind: "hitl_approval"
        attention: AttentionItem
        /** Whose request it is: the paired Host's is answered there. */
        origin: "local" | "remote"
        /** A workflow's own approval step or form, answered by its id. */
        workflow?: { kind: "approval" | "form"; id: string; workflowId: string }
        outbound?: RunApprovalSummary["outbound"]
        risk?: RunApprovalSummary["risk"]
        detail?: RunApprovalSummary["detail"]
        detailTruncated?: boolean
      }
    | {
        kind: "sla_overdue"
        dueAt: number
        conversationKey: string
        sessionId: string
        override: ConversationOverrideRow
      }
    | {
        kind: "blocked_commitment"
        commitment:
          | { kind: "inbound_recovery"; job: InboundRecoveryJob }
          | { kind: "draft_follow_up"; draft: ConnectorDraftRow }
          | { kind: "goal"; goal: Goal }
          | { kind: "scheduled_task"; taskId: string; needsApproval: boolean; error?: string }
          | { kind: "agent_task"; task: StuckAgentTask }
      }
    | {
        /** Nobody knows whether this message arrived. */
        kind: "delivery_unknown"
        conversationKey: string
        job: OutboundJobRow
      }
    | { kind: "result_verdict"; result: WaitingResult }
    | { kind: "radar_suggestion"; suggestion: OpenRadarSuggestion }
  )

const PRIORITY_RANK: Record<ResponsibilityPriority, number> = {
  urgent: 0,
  high: 1,
  normal: 2,
}

export function sortPersonalResponsibilities(
  items: readonly PersonalResponsibilityItem[]
): PersonalResponsibilityItem[] {
  return [...items].sort((a, b) => {
    const p = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
    if (p !== 0) return p
    if (a.dueAt !== undefined && b.dueAt !== undefined && a.dueAt !== b.dueAt) {
      return a.dueAt - b.dueAt
    }
    if (a.dueAt !== undefined && b.dueAt === undefined) return -1
    if (a.dueAt === undefined && b.dueAt !== undefined) return 1
    return b.createdAt - a.createdAt || a.id.localeCompare(b.id)
  })
}

/** Every queue's rows, as last read. */
export interface ResponsibilityInputs {
  now: number
  /** Conversation titles by `conversationKey`. */
  titles?: ReadonlyMap<string, string>
  drafts?: readonly ConnectorDraftRow[]
  conversations?: readonly ConversationOverrideRow[]
  goals?: readonly Goal[]
  tasks?: readonly FailedTask[]
  recoveries?: readonly InboundRecoveryJob[]
  /** Approved drafts whose approval set off more than their message. */
  followUps?: readonly ConnectorDraftRow[]
  /** Messages nobody knows the fate of. */
  unknownDeliveries?: readonly OutboundJobRow[]
  /** Results no person has judged yet. */
  results?: readonly WaitingResult[]
  /** Board tasks whose dependency can no longer finish. */
  stuckTasks?: readonly StuckAgentTask[]
  suggestions?: readonly OpenRadarSuggestion[]
  attention?: readonly AttentionItem[]
  /** The paired Host's run and bot approvals. */
  approvals?: readonly RunApprovalSummary[]
  /** Workflow approval steps, on this device or the paired Host. */
  workflowApprovals?: readonly PendingApproval[]
  /** The forms the paired Host's workflows wait on this device for. */
  workflowForms?: readonly WorkflowForm[]
  /** Whose the approvals and forms are. */
  origin?: "local" | "remote"
}

const stillOpen = (deadline: number | undefined, now: number) =>
  deadline === undefined || deadline > now

/**
 * The next moment the list changes by itself: a draft or an approval runs out,
 * or a conversation (`nextDueAt`) goes over its reply time.
 */
export function nextDeadline(
  {
    now,
    drafts,
    followUps,
    attention,
    approvals,
    workflowApprovals,
    workflowForms,
  }: ResponsibilityInputs,
  nextDueAt?: number
): number | undefined {
  const deadlines = [
    nextDueAt,
    ...(drafts ?? []).map((draft) => draft.expiresAt),
    ...(followUps ?? []).map(followUpStallsAt),
    ...(attention ?? []).map((item) => item.interrupt?.expiresAt),
    ...(approvals ?? []).map((approval) => approval.expiresAt),
    ...(workflowApprovals ?? []).map((approval) => approval.timeoutAt),
    ...(workflowForms ?? []).map((form) => form.expiresAt),
  ].filter((at): at is number => at !== undefined && at > now)
  return deadlines.length > 0 ? Math.min(...deadlines) : undefined
}

function localOutboundForAttention(
  item: AttentionItem
): RunApprovalSummary["outbound"] | undefined {
  const parked = item.interrupt?.id ? runApprovalOutbound(item.interrupt.id) : undefined
  const outbound = [item.approval?.outbound, parked].find(
    (candidate) => candidate?.enforced && candidate.targets.length > 0
  )
  return (
    outbound && {
      recipients: outbound.targets,
      allowForRequest: outboundGrantableForRequest(outbound),
    }
  )
}

function attentionItemFromRemoteApproval(approval: RunApprovalSummary): AttentionItem {
  return {
    id: `run:${approval.interruptId}`,
    source: "run",
    kind: "run-approval",
    title: approval.title || approval.runTitle,
    detail: approval.message || approval.runTitle || undefined,
    openedAt: approval.createdAt,
    stale: false,
    runId: approval.runId,
    interrupt: {
      id: approval.interruptId,
      runId: approval.runId,
      type: approval.type,
      status: "pending",
      title: approval.title,
      ...(approval.toolName ? { toolName: approval.toolName } : {}),
      createdAt: approval.createdAt,
      expiresAt: approval.expiresAt,
    } as AttentionItem["interrupt"],
  }
}

export function buildPersonalResponsibilities(
  input: ResponsibilityInputs
): PersonalResponsibilityItem[] {
  const { now, titles } = input
  const items: PersonalResponsibilityItem[] = []

  const seenInterruptIds = new Set<string>()
  for (const item of input.attention ?? []) {
    if (item.stale || (item.interrupt && isInterruptExpired(item.interrupt, now))) continue
    if (item.interrupt?.id) seenInterruptIds.add(item.interrupt.id)
    const outbound = localOutboundForAttention(item)
    const risk = item.interrupt?.approvalRisk
    const rawDetail = item.interrupt?.approvalDetail
    const detailSize = rawDetail ? JSON.stringify(rawDetail).length : 0
    items.push({
      id: `hitl:${item.id}`,
      kind: "hitl_approval",
      priority: "urgent",
      title: item.title,
      subtitle: item.detail ?? item.interrupt?.approvalMessage,
      createdAt: item.openedAt,
      ...(item.interrupt?.expiresAt ? { dueAt: item.interrupt.expiresAt } : {}),
      attention: item,
      origin: "local",
      ...(outbound ? { outbound } : {}),
      ...(risk ? { risk } : {}),
      ...(rawDetail && detailSize <= RUN_APPROVAL_DETAIL_MAX_CHARS ? { detail: rawDetail } : {}),
      ...(rawDetail && detailSize > RUN_APPROVAL_DETAIL_MAX_CHARS ? { detailTruncated: true } : {}),
    })
  }
  for (const approval of input.approvals ?? []) {
    if (seenInterruptIds.has(approval.interruptId) || isInterruptExpired(approval, now)) continue
    seenInterruptIds.add(approval.interruptId)
    const attention = attentionItemFromRemoteApproval(approval)
    items.push({
      id: `hitl:${attention.id}`,
      kind: "hitl_approval",
      priority: "urgent",
      title: attention.title,
      subtitle: attention.detail,
      createdAt: attention.openedAt,
      ...(approval.expiresAt ? { dueAt: approval.expiresAt } : {}),
      attention,
      origin: "remote",
      ...(approval.outbound ? { outbound: approval.outbound } : {}),
      ...(approval.risk ? { risk: approval.risk } : {}),
      ...(approval.detail !== undefined ? { detail: approval.detail } : {}),
      ...(approval.detailTruncated ? { detailTruncated: true } : {}),
    })
  }
  const workflowAsk = (
    kind: "approval" | "form",
    ask: { id: string; runId: string; workflowId: string; title: string; message?: string },
    createdAt: number,
    dueAt: number | undefined
  ): PersonalResponsibilityItem => ({
    id: `hitl:workflow-${kind}:${ask.id}`,
    kind: "hitl_approval",
    priority: "urgent",
    title: ask.title,
    ...(ask.message ? { subtitle: ask.message } : {}),
    createdAt,
    ...(dueAt !== undefined ? { dueAt } : {}),
    attention: {
      id: `workflow-${kind}:${ask.id}`,
      source: "run",
      kind: "run-approval",
      title: ask.title,
      openedAt: createdAt,
      stale: false,
      runId: ask.runId,
    },
    origin: input.origin ?? "local",
    workflow: { kind, id: ask.id, workflowId: ask.workflowId },
  })
  for (const approval of input.workflowApprovals ?? []) {
    if (!stillOpen(approval.timeoutAt, now)) continue
    const { approvalId, requestedAt, timeoutAt } = approval
    items.push(workflowAsk("approval", { ...approval, id: approvalId }, requestedAt, timeoutAt))
  }
  for (const form of input.workflowForms ?? []) {
    if (form.responded || !stillOpen(form.expiresAt, now)) continue
    items.push(workflowAsk("form", form, form.createdAt, form.expiresAt))
  }

  for (const row of input.conversations ?? []) {
    if (!row.nextResponseDueAt || row.nextResponseDueAt >= now) continue
    items.push({
      id: `sla:${row.conversationKey}`,
      kind: "sla_overdue",
      priority: "urgent",
      title: titles?.get(row.conversationKey) ?? row.conversationKey,
      createdAt: row.updatedAt ?? row.createdAt,
      dueAt: row.nextResponseDueAt,
      conversationKey: row.conversationKey,
      sessionId: row.sessionId,
      override: row,
    })
  }

  for (const draft of input.drafts ?? []) {
    if (!stillOpen(draft.expiresAt, now)) continue
    items.push({
      id: `draft:${draft.id}`,
      kind: "outbound_draft",
      priority: "high",
      title: titles?.get(draft.conversationKey) ?? draft.conversationKey,
      createdAt: draft.createdAt,
      ...(draft.expiresAt ? { dueAt: draft.expiresAt } : {}),
      conversationKey: draft.conversationKey,
      sessionId: draft.sessionId,
      draft,
    })
  }

  for (const job of input.recoveries ?? []) {
    items.push({
      id: `recovery:${job.id}`,
      kind: "blocked_commitment",
      priority: "high",
      title: titles?.get(job.conversationKey) ?? job.conversationKey,
      createdAt: job.updatedAt,
      commitment: { kind: "inbound_recovery", job },
    })
  }

  for (const draft of input.followUps ?? []) {
    if (!hasUnfinishedFollowUp(draft, now)) continue
    items.push({
      id: `follow-up:${draft.id}`,
      kind: "blocked_commitment",
      priority: "high",
      title:
        titles?.get(draft.conversationKey) ??
        draft.postApprovalAction?.briefTitle ??
        draft.conversationKey,
      createdAt: draft.updatedAt ?? draft.createdAt,
      commitment: { kind: "draft_follow_up", draft },
    })
  }

  for (const job of input.unknownDeliveries ?? []) {
    const text = segmentsToPlainText(job.request.segments).trim()
    items.push({
      id: `delivery:${job.id}`,
      kind: "delivery_unknown",
      priority: "high",
      title: titles?.get(job.conversationKey) ?? job.conversationKey,
      ...(text ? { subtitle: text.slice(0, 280) } : {}),
      createdAt: job.claimedAt ?? job.createdAt,
      conversationKey: job.conversationKey,
      job,
    })
  }

  for (const goal of input.goals ?? []) {
    items.push({
      id: `goal:${goal.id}`,
      kind: "blocked_commitment",
      priority: "high",
      title: (goal.safeObjective ?? goal.rawObjective ?? goal.id).trim().slice(0, 140),
      createdAt: goal.updatedAt ?? goal.createdAt,
      commitment: { kind: "goal", goal },
    })
  }

  for (const task of input.tasks ?? []) {
    items.push({
      id: `task:${task.id}`,
      kind: "blocked_commitment",
      priority: "high",
      title: task.name,
      createdAt: taskUpdatedAt(task),
      commitment: {
        kind: "scheduled_task",
        taskId: task.id,
        needsApproval: awaitsApproval(task),
        ...(task.lastError ? { error: task.lastError } : {}),
      },
    })
  }

  for (const task of input.stuckTasks ?? []) {
    items.push({
      id: `agent-task:${task.id}`,
      kind: "blocked_commitment",
      priority: "high",
      title: task.title,
      createdAt: task.updatedAt,
      commitment: { kind: "agent_task", task },
    })
  }

  for (const result of input.results ?? []) {
    items.push({
      id: `result:${result.kind === "issue" ? result.issueId : result.taskId}`,
      kind: "result_verdict",
      priority: "high",
      title: result.title,
      ...(result.preview ? { subtitle: result.preview } : {}),
      createdAt: result.since,
      result,
    })
  }

  for (const suggestion of input.suggestions ?? []) {
    items.push({
      id: `radar:${suggestion.suggestionId}`,
      kind: "radar_suggestion",
      priority: suggestion.state === "dispatch-failed" ? "high" : "normal",
      title: suggestion.text,
      createdAt: suggestion.generatedAt,
      suggestion,
    })
  }

  return sortPersonalResponsibilities(items)
}
