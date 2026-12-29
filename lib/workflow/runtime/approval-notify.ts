/**
 * Fan-out for `action.approval.request` (ADR 0061 P2).
 *
 * A fresh approval reaches humans through three surfaces:
 *
 *  1. Desktop notification center (`notify()`, `directed: true`) with
 *     persisted Approve / Reject actions — the command handler installed by
 *     {@link installApprovalNotificationActions} resolves the registry.
 *  2. `workflow://approval-request` — live WS frame to foreground paired
 *     devices. Carries the full title/message: the WS channel terminates on
 *     the paired device itself (TLS-pinned / HMAC WebRTC), same trust as
 *     chat streaming.
 *  3. `workflow://approval-pending` — push trigger for backgrounded devices.
 *     Ids ONLY: this payload transits APNs/FCM, so no user-authored text.
 *
 * Resolution emits `workflow://approval-resolved` so foreground devices
 * clear their pending list immediately.
 *
 * Notification copy is English by precedent (runtime notifications — see
 * TeamNotifier / handoff.ts). Companion delivery uses the host-neutral event
 * publisher, so both a desktop and a headless Node backend reach paired devices. All
 * delivery is best-effort: a lost frame degrades to the pending-approvals RPC
 * (`workflow_approval_list`) the mobile card polls on mount / refresh.
 */

import { workflowExecutionRunId } from "@/lib/execution/workflow-bridge"
import { announceEndedWaitpoints } from "@/lib/db/workflow-waitpoints"
import { registerNotificationCommand } from "@/lib/notifications/action-registry"
import { emitCompanionEvent } from "./companion-run-events"
import { workflowRunHref } from "@/lib/workflow/runs/run-href"
import type { WorkflowWaitpoint } from "@cognia/plugin-contract/types/workflow/waitpoint"
import { respondToApproval, type ApprovalDecision, type PendingApproval } from "./approval-registry"

export const APPROVAL_REQUEST_CHANNEL = "workflow://approval-request"
export const APPROVAL_PENDING_PUSH_CHANNEL = "workflow://approval-pending"
export const APPROVAL_RESOLVED_CHANNEL = "workflow://approval-resolved"

/** Notification-action command key (persisted on center rows). */
export const APPROVAL_RESPOND_COMMAND = "workflow.approval.respond"

export interface ApprovalNotifyDeps {
  notify?: (
    input: {
      source: "workflow"
      level: "warning"
      title: string
      body?: string
      href: string
      dedupeKey: string
      directed: true
      sourceRef: { kind: string; id: string }
      actions: Array<{
        id: string
        label: string
        command: string
        args: Record<string, unknown>
        variant?: "primary" | "secondary"
      }>
    },
    host: import("@/lib/notifications/notify").NotifyHostOptions
  ) => Promise<string>
  emit?: (event: string, payload: unknown) => Promise<void>
}

async function defaultNotify(
  input: Parameters<NonNullable<ApprovalNotifyDeps["notify"]>>[0],
  host: import("@/lib/notifications/notify").NotifyHostOptions
): Promise<string> {
  const { notify } = await import("@/lib/notifications/runtime")
  return notify(input, host)
}

/** Announce a fresh approval on every surface. Best-effort, never throws. */
export async function notifyApprovalRequested(
  entry: PendingApproval,
  deps: ApprovalNotifyDeps = {}
): Promise<void> {
  try {
    await (deps.notify ?? defaultNotify)(
      {
        source: "workflow",
        level: "warning",
        title: `Approval requested: ${entry.title}`,
        ...(entry.message ? { body: entry.message } : {}),
        href: workflowRunHref(entry.workflowId, entry.runId),
        dedupeKey: entry.approvalId,
        directed: true,
        sourceRef: { kind: "workflow-approval", id: entry.approvalId },
        actions: [
          {
            id: "approve",
            label: "Approve",
            command: APPROVAL_RESPOND_COMMAND,
            args: { approvalId: entry.approvalId, decision: "approved" },
            variant: "primary",
          },
          {
            id: "reject",
            label: "Reject",
            command: APPROVAL_RESPOND_COMMAND,
            args: { approvalId: entry.approvalId, decision: "rejected" },
            variant: "secondary",
          },
        ],
      },
      { personalContext: { executionRunId: workflowExecutionRunId(entry.runId) } }
    )
  } catch (err) {
    console.warn("approval notify: notification center delivery failed", err)
  }

  const emit = deps.emit ?? emitCompanionEvent
  try {
    await emit(APPROVAL_REQUEST_CHANNEL, entry)
    await emit(APPROVAL_PENDING_PUSH_CHANNEL, {
      approvalId: entry.approvalId,
      runId: entry.runId,
      workflowId: entry.workflowId,
    })
  } catch (err) {
    console.warn("approval notify: companion fan-out failed", err)
  }
}

/**
 * How an approval stopped waiting: a person's decision, or the wait itself
 * ending (its deadline, or the run being cancelled).
 */
export type ApprovalSettlement = ApprovalDecision | "timed_out" | "cancelled"

/**
 * Announce that an approval stopped waiting so foreground devices drop it
 * from their list. Sent for a timeout and a cancellation too: a device that
 * only heard about decisions kept offering buttons the run would refuse.
 */
export async function notifyApprovalResolved(
  entry: Pick<PendingApproval, "approvalId" | "runId" | "workflowId">,
  decision: ApprovalSettlement,
  deps: ApprovalNotifyDeps = {}
): Promise<void> {
  try {
    await (deps.emit ?? emitCompanionEvent)(APPROVAL_RESOLVED_CHANNEL, {
      approvalId: entry.approvalId,
      runId: entry.runId,
      workflowId: entry.workflowId,
      decision,
    })
  } catch (err) {
    console.warn("approval notify: resolved fan-out failed", err)
  }
}

/**
 * Announce the waits that ended with their run (`cancelRunWaitpoints`): to this
 * window and the native store, and an approval among them also to the devices
 * that still offer its buttons.
 */
export async function announceRunWaitsEnded(ended: readonly WorkflowWaitpoint[]): Promise<void> {
  await announceEndedWaitpoints(ended)
  for (const { id: approvalId, runId, workflowId, kind } of ended) {
    if (kind === "approval" || kind === "risk_gate")
      await notifyApprovalResolved({ approvalId, runId, workflowId }, "cancelled")
  }
}

/**
 * Install the notification-action command handler. Mounted once at boot by
 * the workflow runtime provider; returns the unregister function.
 */
export function installApprovalNotificationActions(): () => void {
  return registerNotificationCommand(APPROVAL_RESPOND_COMMAND, async (ctx) => {
    const approvalIdArg = ctx.args?.approvalId
    const decision = ctx.args?.decision
    if (typeof approvalIdArg !== "string") return false
    if (decision !== "approved" && decision !== "rejected") return false
    const result = await respondToApproval(approvalIdArg, { decision, respondedBy: "desktop" })
    if (result.ok) return
    // The first decision stands (another device, the cockpit), or the wait is
    // over; say which, so the click is not reported as the decision.
    return {
      ok: false,
      reason:
        result.reason === "already-decided"
          ? "already-handled"
          : result.reason === "expired"
            ? "expired"
            : "gone",
    }
  })
}
