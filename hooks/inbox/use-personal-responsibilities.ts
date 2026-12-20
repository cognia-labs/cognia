"use client"

/**
 * Unified personal-responsibility aggregation hook for Inbox `/inbox/needs-me`.
 *
 * Combines the five local responsibility queues into one prioritized feed:
 *  1. `outbound_draft`     — pending `connectorDrafts` awaiting send approval
 *  2. `hitl_approval`      — live & durable HITL asks (`AttentionItem`s & paired-host approvals)
 *  3. `sla_overdue`        — conversations past `nextResponseDueAt`
 *  4. `blocked_commitment` — stalled inbound jobs (`recovery_required`),
 *                            paused/limited `chatGoals`, and failed `scheduledTasks`
 *  5. `radar_suggestion`   — undecided `pending` Radar suggestions
 */

import { useEffect, useMemo, useSyncExternalStore } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import {
  getAttentionServerSnapshot,
  getAttentionSnapshot,
  subscribeAttention,
} from "@/lib/attention/attention-store"
import type { AttentionItem } from "@/lib/attention/types"
import { useInboxWriteRoute } from "@/lib/connectors/inbox-writes/use-inbox-write-route"
import { type InboxWriteRoute } from "@/lib/connectors/inbox-writes/route"
import { runApprovalOutbound } from "@/lib/execution/run-approval-outbound"
import {
  RUN_APPROVAL_DETAIL_MAX_CHARS,
  type RunApprovalSummary,
} from "@/lib/execution/run-approvals"
import { outboundGrantableForRequest } from "@/lib/policy/action-review/policy"
import { getRuntimeSnapshot, subscribeRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { collectPages, isPage, type Page } from "@/lib/tauri/companion-paging"
import { onTransportChange, transport } from "@/lib/tauri/transport-instance"
import { subscribeActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { isOverdue } from "@/lib/connectors/sla"
import type { ConnectorDraftRow, ConversationOverrideRow } from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"
import { readVerifiedSessionListRows } from "@/lib/db/session-list"
import type { DBScheduledTask } from "@/lib/db/scheduled-task-types"
import {
  listPendingRadarSuggestions,
  type PendingRadarSuggestionItem,
} from "@/lib/radar/suggestions"
import {
  useInboundRecoveryJobs,
  type InboundRecoveryJob,
} from "@/hooks/connectors/use-inbound-recovery-jobs"
import { usePendingDraftsQuery } from "@/hooks/connectors/use-pending-drafts"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import type { Goal } from "@cognia/plugin-contract/types/goal"
import type { ScheduledTask } from "@/types/scheduler"

export type ResponsibilityKind =
  "outbound_draft" | "hitl_approval" | "sla_overdue" | "blocked_commitment" | "radar_suggestion"

export type ResponsibilityPriority = "urgent" | "high" | "normal"

export type PersonalResponsibilityItem =
  | {
      id: string
      kind: "outbound_draft"
      priority: ResponsibilityPriority
      title: string
      subtitle?: string
      createdAt: number
      dueAt?: number
      conversationKey: string
      sessionId: string
      draft: ConnectorDraftRow
    }
  | {
      id: string
      kind: "hitl_approval"
      priority: ResponsibilityPriority
      title: string
      subtitle?: string
      createdAt: number
      dueAt?: number
      attention: AttentionItem
      origin?: "local" | "remote"
      outbound?: RunApprovalSummary["outbound"]
      risk?: RunApprovalSummary["risk"]
      detail?: RunApprovalSummary["detail"]
      detailTruncated?: boolean
    }
  | {
      id: string
      kind: "sla_overdue"
      priority: ResponsibilityPriority
      title: string
      subtitle?: string
      createdAt: number
      dueAt: number
      overdueMinutes: number
      conversationKey: string
      sessionId: string
      override: ConversationOverrideRow
    }
  | {
      id: string
      kind: "blocked_commitment"
      priority: ResponsibilityPriority
      commitmentKind: "inbound_recovery" | "goal" | "scheduled_task"
      title: string
      subtitle?: string
      createdAt: number
      dueAt?: number
      conversationKey?: string
      sessionId?: string
      taskId?: string
      inboundJob?: InboundRecoveryJob
    }
  | {
      id: string
      kind: "radar_suggestion"
      priority: ResponsibilityPriority
      title: string
      subtitle?: string
      createdAt: number
      dueAt?: number
      radar: PendingRadarSuggestionItem
    }

const PRIORITY_RANK: Record<ResponsibilityPriority, number> = {
  urgent: 0,
  high: 1,
  normal: 2,
}

const BLOCKED_GOAL_STATUSES = new Set(["paused", "budget_limited", "turn_limited", "timed_out"])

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

export interface ResponsibilityDbSnapshot {
  sessionTitles: Map<string, string>
  overdueOverrides: ConversationOverrideRow[]
  recoveryJobs: InboundRecoveryJob[]
  blockedGoals: Goal[]
  failedTasks: Array<DBScheduledTask | ScheduledTask>
  radarSuggestions: PendingRadarSuggestionItem[]
  now: number
}

function parseTaskUpdatedMs(
  updatedAt: Date | string | number | undefined,
  fallback: number
): number {
  if (updatedAt instanceof Date) return updatedAt.getTime()
  if (typeof updatedAt === "number") return Number.isFinite(updatedAt) ? updatedAt : fallback
  if (typeof updatedAt === "string") {
    const asNum = Number(updatedAt)
    if (Number.isFinite(asNum)) return asNum
    const parsed = Date.parse(updatedAt)
    if (!Number.isNaN(parsed)) return parsed
  }
  return fallback
}

const REMOTE_APPROVAL_EVENTS = ["run://approval-pending", "run://approval-resolved"] as const
const MAX_REMOTE_APPROVALS = 200
const EMPTY_REMOTE_APPROVALS: readonly RunApprovalSummary[] = Object.freeze([])

interface RemoteApprovalsSnapshot {
  readonly scopeKey: string | null
  readonly items: readonly RunApprovalSummary[]
}

const EMPTY_REMOTE_SNAPSHOT: RemoteApprovalsSnapshot = Object.freeze({
  scopeKey: null,
  items: EMPTY_REMOTE_APPROVALS,
})

const remoteStore: {
  scopeKey: string | null
  items: readonly RunApprovalSummary[]
  snapshot: RemoteApprovalsSnapshot
  requestSeq: number
  listeners: Set<() => void>
  transportUnsubs: Array<() => void>
  transportChangeUnsub: (() => void) | null
  activeRemoteUnsub: (() => void) | null
} = {
  scopeKey: null,
  items: EMPTY_REMOTE_APPROVALS,
  snapshot: EMPTY_REMOTE_SNAPSHOT,
  requestSeq: 0,
  listeners: new Set(),
  transportUnsubs: [],
  transportChangeUnsub: null,
  activeRemoteUnsub: null,
}

async function fetchRemoteApprovalPage(
  pageToken: string | undefined
): Promise<Page<RunApprovalSummary>> {
  const result = await transport.call("execution_run_approval_list", pageToken ? { pageToken } : {})
  return isPage(result) ? (result as Page<RunApprovalSummary>) : { items: [] }
}

function publishRemoteApprovals(): void {
  remoteStore.snapshot =
    remoteStore.scopeKey === null && remoteStore.items.length === 0
      ? EMPTY_REMOTE_SNAPSHOT
      : { scopeKey: remoteStore.scopeKey, items: remoteStore.items }
  for (const fn of [...remoteStore.listeners]) fn()
}

function bindRemoteApprovalEvents(): void {
  for (const off of remoteStore.transportUnsubs) off()
  remoteStore.transportUnsubs =
    typeof transport.subscribe === "function"
      ? REMOTE_APPROVAL_EVENTS.map((channel) =>
          transport.subscribe(channel, () => {
            if (remoteStore.scopeKey !== null) void refreshRemoteApprovals()
          })
        )
      : []
}

function ensureRemoteTransportBindings(): void {
  if (remoteStore.transportUnsubs.length === 0) {
    bindRemoteApprovalEvents()
  }
  if (!remoteStore.transportChangeUnsub && typeof onTransportChange === "function") {
    remoteStore.transportChangeUnsub = onTransportChange(() => {
      if (remoteStore.scopeKey === null) return
      remoteStore.requestSeq += 1
      remoteStore.items = EMPTY_REMOTE_APPROVALS
      publishRemoteApprovals()
      bindRemoteApprovalEvents()
      void refreshRemoteApprovals()
    })
  }
  if (!remoteStore.activeRemoteUnsub && typeof subscribeActiveRemoteTransport === "function") {
    remoteStore.activeRemoteUnsub = subscribeActiveRemoteTransport(() => {
      if (remoteStore.scopeKey === null) return
      remoteStore.requestSeq += 1
      remoteStore.items = EMPTY_REMOTE_APPROVALS
      publishRemoteApprovals()
      void refreshRemoteApprovals()
    })
  }
}

function detachRemoteTransportBindings(): void {
  for (const off of remoteStore.transportUnsubs) off()
  remoteStore.transportUnsubs = []
  remoteStore.transportChangeUnsub?.()
  remoteStore.transportChangeUnsub = null
  remoteStore.activeRemoteUnsub?.()
  remoteStore.activeRemoteUnsub = null
}

/**
 * Reload pending approvals from the currently active remote Host and broadcast
 * the refreshed list to every subscribed surface (NeedsMeCenter, InboxSidebar,
 * MobileInboxBody). Out-of-order and post-teardown responses are ignored.
 */
export async function refreshRemoteApprovals(): Promise<void> {
  const scopeKey = remoteStore.scopeKey
  if (!scopeKey) {
    if (remoteStore.items.length > 0) {
      remoteStore.items = EMPTY_REMOTE_APPROVALS
      publishRemoteApprovals()
    }
    return
  }
  const seq = ++remoteStore.requestSeq
  try {
    const list = await collectPages(fetchRemoteApprovalPage, { maxItems: MAX_REMOTE_APPROVALS })
    if (
      remoteStore.requestSeq !== seq ||
      remoteStore.scopeKey !== scopeKey ||
      remoteStore.listeners.size === 0
    ) {
      return
    }
    remoteStore.items = list
    publishRemoteApprovals()
  } catch {
    // Host unreachable or older host without approval RPC: preserve this scope's
    // last list (already cleared to [] whenever scopeKey or transport changes).
  }
}

function syncRemoteApprovalsScope(nextScopeKey: string | null): void {
  if (nextScopeKey === null) {
    if (
      remoteStore.scopeKey !== null ||
      remoteStore.items.length > 0 ||
      remoteStore.transportUnsubs.length > 0 ||
      remoteStore.transportChangeUnsub !== null ||
      remoteStore.activeRemoteUnsub !== null
    ) {
      remoteStore.requestSeq += 1
      detachRemoteTransportBindings()
      remoteStore.scopeKey = null
      remoteStore.items = EMPTY_REMOTE_APPROVALS
      publishRemoteApprovals()
    }
    return
  }
  if (remoteStore.scopeKey !== nextScopeKey) {
    remoteStore.requestSeq += 1
    remoteStore.scopeKey = nextScopeKey
    remoteStore.items = EMPTY_REMOTE_APPROVALS
    publishRemoteApprovals()
    ensureRemoteTransportBindings()
    void refreshRemoteApprovals()
    return
  }
  ensureRemoteTransportBindings()
}

function subscribeRemoteApprovals(listener: () => void): () => void {
  remoteStore.listeners.add(listener)
  return () => {
    remoteStore.listeners.delete(listener)
    if (remoteStore.listeners.size === 0) {
      remoteStore.requestSeq += 1
      detachRemoteTransportBindings()
      remoteStore.scopeKey = null
      remoteStore.items = EMPTY_REMOTE_APPROVALS
      remoteStore.snapshot = EMPTY_REMOTE_SNAPSHOT
    }
  }
}

function getRemoteApprovalsSnapshot(): RemoteApprovalsSnapshot {
  return remoteStore.snapshot
}

function getRemoteApprovalsServerSnapshot(): RemoteApprovalsSnapshot {
  return EMPTY_REMOTE_SNAPSHOT
}

export function resetRemoteApprovalsForTests(): void {
  remoteStore.requestSeq += 1
  detachRemoteTransportBindings()
  remoteStore.listeners.clear()
  remoteStore.scopeKey = null
  remoteStore.items = EMPTY_REMOTE_APPROVALS
  remoteStore.snapshot = EMPTY_REMOTE_SNAPSHOT
}

function getCompanionTargetId(): string | null {
  return getRuntimeSnapshot().target?.id ?? null
}

function getServerCompanionTargetId(): string | null {
  return null
}

function localOutboundForAttention(
  item: AttentionItem
): RunApprovalSummary["outbound"] | undefined {
  const approvalOutbound = item.approval?.outbound
  if (approvalOutbound?.enforced && approvalOutbound.targets.length > 0) {
    return {
      recipients: approvalOutbound.targets,
      allowForRequest: outboundGrantableForRequest(approvalOutbound),
    }
  }
  if (item.interrupt?.id) {
    const parked = runApprovalOutbound(item.interrupt.id)
    if (parked?.enforced && parked.targets.length > 0) {
      return {
        recipients: parked.targets,
        allowForRequest: outboundGrantableForRequest(parked),
      }
    }
  }
  return undefined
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

export function buildPersonalResponsibilities(input: {
  drafts: readonly ConnectorDraftRow[]
  attention: readonly AttentionItem[]
  remoteApprovals?: readonly RunApprovalSummary[]
  dbSnapshot: ResponsibilityDbSnapshot
}): PersonalResponsibilityItem[] {
  const { drafts, attention, dbSnapshot } = input
  const { now, sessionTitles } = dbSnapshot
  const items: PersonalResponsibilityItem[] = []

  const seenInterruptIds = new Set<string>()
  for (const item of attention) {
    if (item.stale) continue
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
  for (const approval of input.remoteApprovals ?? []) {
    if (seenInterruptIds.has(approval.interruptId)) continue
    seenInterruptIds.add(approval.interruptId)
    const att = attentionItemFromRemoteApproval(approval)
    items.push({
      id: `hitl:${att.id}`,
      kind: "hitl_approval",
      priority: "urgent",
      title: att.title,
      subtitle: att.detail,
      createdAt: att.openedAt,
      ...(approval.expiresAt ? { dueAt: approval.expiresAt } : {}),
      attention: att,
      origin: "remote",
      ...(approval.outbound ? { outbound: approval.outbound } : {}),
      ...(approval.risk ? { risk: approval.risk } : {}),
      ...(approval.detail !== undefined ? { detail: approval.detail } : {}),
      ...(approval.detailTruncated ? { detailTruncated: true } : {}),
    })
  }

  for (const row of dbSnapshot.overdueOverrides) {
    if (!isOverdue(row, now) || !row.nextResponseDueAt) continue
    const overdueMinutes = Math.max(1, Math.round((now - row.nextResponseDueAt) / 60_000))
    items.push({
      id: `sla:${row.conversationKey}`,
      kind: "sla_overdue",
      priority: "urgent",
      title: sessionTitles.get(row.conversationKey) ?? row.conversationKey,
      createdAt: row.updatedAt ?? row.createdAt,
      dueAt: row.nextResponseDueAt,
      overdueMinutes,
      conversationKey: row.conversationKey,
      sessionId: row.sessionId,
      override: row,
    })
  }

  for (const draft of drafts) {
    if (draft.expiresAt !== undefined && draft.expiresAt <= now) continue
    items.push({
      id: `draft:${draft.id}`,
      kind: "outbound_draft",
      priority: "high",
      title: sessionTitles.get(draft.conversationKey) ?? draft.conversationKey,
      createdAt: draft.createdAt,
      ...(draft.expiresAt ? { dueAt: draft.expiresAt } : {}),
      conversationKey: draft.conversationKey,
      sessionId: draft.sessionId,
      draft,
    })
  }

  for (const job of dbSnapshot.recoveryJobs) {
    items.push({
      id: `recovery:${job.id}`,
      kind: "blocked_commitment",
      priority: "high",
      commitmentKind: "inbound_recovery",
      title: sessionTitles.get(job.conversationKey) ?? job.conversationKey,
      subtitle: job.recoveryReason,
      createdAt: job.updatedAt,
      conversationKey: job.conversationKey,
      inboundJob: job,
    })
  }

  for (const goal of dbSnapshot.blockedGoals) {
    if (!BLOCKED_GOAL_STATUSES.has(goal.status)) continue
    items.push({
      id: `goal:${goal.id}`,
      kind: "blocked_commitment",
      priority: "high",
      commitmentKind: "goal",
      title: (goal.safeObjective ?? goal.rawObjective ?? goal.id).trim().slice(0, 140),
      subtitle: goal.status,
      createdAt: goal.updatedAt ?? goal.createdAt,
      sessionId: goal.sessionId,
    })
  }

  for (const task of dbSnapshot.failedTasks) {
    const updatedAt = parseTaskUpdatedMs(task.updatedAt, now)
    items.push({
      id: `task:${task.id}`,
      kind: "blocked_commitment",
      priority: "high",
      commitmentKind: "scheduled_task",
      title: task.name,
      subtitle: task.lastError ?? task.status,
      createdAt: updatedAt,
      taskId: task.id,
    })
  }

  for (const suggestion of dbSnapshot.radarSuggestions) {
    items.push({
      id: `radar:${suggestion.suggestionId}`,
      kind: "radar_suggestion",
      priority: "normal",
      title: suggestion.text,
      subtitle: suggestion.verdict || undefined,
      createdAt: suggestion.generatedAt,
      radar: suggestion,
    })
  }

  return sortPersonalResponsibilities(items)
}

async function queryResponsibilityDbSnapshot(remote: boolean): Promise<ResponsibilityDbSnapshot> {
  const now = Date.now()
  if (typeof window === "undefined" || typeof indexedDB === "undefined") {
    return {
      sessionTitles: new Map(),
      overdueOverrides: [],
      recoveryJobs: [],
      blockedGoals: [],
      failedTasks: [],
      radarSuggestions: [],
      now,
    }
  }
  try {
    const db = getDb()
    const [
      listRows,
      overdueCandidates,
      recoveryJobs,
      blockedGoals,
      errorTasks,
      failedCountTasks,
      radarSuggestions,
    ] = await Promise.all([
      readVerifiedSessionListRows(db),
      db.conversationOverrides.where("nextResponseDueAt").below(now).toArray(),
      remote ? [] : db.connectorInboundJobs.where("status").equals("recovery_required").toArray(),
      db.chatGoals
        .where("status")
        .anyOf([...BLOCKED_GOAL_STATUSES])
        .toArray(),
      db.scheduledTasks.where("status").equals("error").toArray(),
      db.scheduledTasks.where("failureCount").above(0).toArray(),
      listPendingRadarSuggestions(),
    ])
    const sessions =
      listRows !== undefined
        ? listRows
        : await db.sessions.filter((s) => s.platformBinding != null).toArray()
    const sessionTitles = new Map<string, string>()
    for (const s of sessions) {
      const ck = s.platformBinding?.conversationKey
      if (ck) sessionTitles.set(ck, s.title || ck)
    }
    const candidateTasks = new Map<string, DBScheduledTask>()
    for (const task of errorTasks) candidateTasks.set(task.id, task)
    for (const task of failedCountTasks) candidateTasks.set(task.id, task)
    return {
      sessionTitles,
      overdueOverrides: overdueCandidates.filter((row) => isOverdue(row, now)),
      recoveryJobs,
      blockedGoals,
      failedTasks: [...candidateTasks.values()].filter(
        (task) =>
          task.status === "error" ||
          (task.consecutiveFailures ?? 0) > 0 ||
          (task.failureCount > 0 && Boolean(task.lastError))
      ),
      radarSuggestions,
      now,
    }
  } catch {
    return {
      sessionTitles: new Map(),
      overdueOverrides: [],
      recoveryJobs: [],
      blockedGoals: [],
      failedTasks: [],
      radarSuggestions: [],
      now,
    }
  }
}

export function usePersonalResponsibilities(): {
  loading: boolean
  items: PersonalResponsibilityItem[]
  countsByKind: Record<ResponsibilityKind, number>
  route: InboxWriteRoute
  refreshRemoteApprovals: () => Promise<void>
} {
  const dbEpoch = useActiveDatabaseEpoch()
  const route = useInboxWriteRoute()
  const activeHostId = useRemoteHostStore((s) => s.activeHostId)
  const companionTargetId = useSyncExternalStore(
    subscribeRuntimeSnapshot,
    getCompanionTargetId,
    getServerCompanionTargetId
  )
  const draftsQuery = usePendingDraftsQuery()
  const attention = useSyncExternalStore(
    subscribeAttention,
    getAttentionSnapshot,
    getAttentionServerSnapshot
  )
  const dbSnapshotResult = useLiveQuery<{ epoch: number; snapshot: ResponsibilityDbSnapshot }>(
    async () => ({
      epoch: dbEpoch,
      snapshot: await queryResponsibilityDbSnapshot(route === "remote"),
    }),
    ["personal-responsibilities-db", dbEpoch, route]
  )
  const remoteSnapshot = useSyncExternalStore(
    subscribeRemoteApprovals,
    getRemoteApprovalsSnapshot,
    getRemoteApprovalsServerSnapshot
  )

  const targetScopeKey =
    route === "remote"
      ? `${route}:${dbEpoch}:${activeHostId ?? ""}:${companionTargetId ?? ""}`
      : null

  const hostRecoveries = useInboundRecoveryJobs(
    targetScopeKey ? { all: true, targetScopeKey } : undefined
  )

  useEffect(() => {
    syncRemoteApprovalsScope(targetScopeKey)
  }, [targetScopeKey])

  return useMemo(() => {
    const validSnapshot =
      dbSnapshotResult &&
      typeof dbSnapshotResult === "object" &&
      dbSnapshotResult.epoch === dbEpoch &&
      "overdueOverrides" in dbSnapshotResult.snapshot
        ? dbSnapshotResult.snapshot
        : undefined
    const loading = draftsQuery === undefined || validSnapshot === undefined
    const scopedRemoteApprovals =
      targetScopeKey && remoteSnapshot.scopeKey === targetScopeKey
        ? remoteSnapshot.items
        : undefined
    const items = buildPersonalResponsibilities({
      drafts: draftsQuery ?? [],
      attention,
      remoteApprovals: scopedRemoteApprovals,
      dbSnapshot: validSnapshot
        ? {
            ...validSnapshot,
            recoveryJobs: targetScopeKey ? hostRecoveries : validSnapshot.recoveryJobs,
          }
        : {
            sessionTitles: new Map(),
            overdueOverrides: [],
            recoveryJobs: hostRecoveries,
            blockedGoals: [],
            failedTasks: [],
            radarSuggestions: [],
            now: 0,
          },
    })
    const countsByKind: Record<ResponsibilityKind, number> = {
      outbound_draft: 0,
      hitl_approval: 0,
      sla_overdue: 0,
      blocked_commitment: 0,
      radar_suggestion: 0,
    }
    for (const item of items) {
      countsByKind[item.kind] += 1
    }
    return { loading, items, countsByKind, route, refreshRemoteApprovals }
  }, [
    attention,
    dbEpoch,
    dbSnapshotResult,
    draftsQuery,
    remoteSnapshot,
    route,
    targetScopeKey,
    hostRecoveries,
  ])
}

export function usePersonalResponsibilityCount(): number {
  const { items } = usePersonalResponsibilities()
  return items.length
}
