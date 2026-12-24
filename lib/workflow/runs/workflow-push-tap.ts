/**
 * Where a tapped workflow push opens on the phone (ADR-0061).
 *
 * The Host sends ids and no link, and the push does not name its channel, so
 * the page follows from which ids came along:
 *
 *  - `approvalId` (`workflow://approval-pending`) and `requestId`
 *    (`workflow://human-input-pending`): the phone's workflow page, whose cards
 *    answer both, with the tapped one first;
 *  - `requestId` with `targetDeviceId` (`workflow://step-pending`): the run. The
 *    step itself needs no page, it starts on the device it is for as soon as
 *    the app is open;
 *  - `status` (`workflow://run-terminal`): the run.
 *
 * A push payload is data from outside the app: the link is built from its ids,
 * never read from it.
 */

import { workflowRunHref } from "@/lib/workflow/runs/run-href"

/** The query keys of `/workflows` naming the request a notification was about. */
export const WORKFLOW_REQUEST_PARAMS = { approval: "approval", form: "form" } as const

function id(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null
}

/** The workflow page with one approval or form first, to answer it. */
export function workflowRequestHref(
  kind: keyof typeof WORKFLOW_REQUEST_PARAMS,
  requestId: string
): string {
  return `/workflows?${new URLSearchParams({ [WORKFLOW_REQUEST_PARAMS[kind]]: requestId })}`
}

/** The page a tapped workflow push opens, or null when the push is not one. */
export function workflowPushTapHref(data: Record<string, unknown> | undefined): string | null {
  const workflowId = id(data?.workflowId)
  const runId = id(data?.runId)
  if (!data || !workflowId || !runId) return null
  const approvalId = id(data.approvalId)
  if (approvalId) return workflowRequestHref("approval", approvalId)
  const requestId = id(data.requestId)
  if (requestId && !id(data.targetDeviceId)) return workflowRequestHref("form", requestId)
  if (requestId || id(data.status)) return workflowRunHref(workflowId, runId)
  return null
}

/** How the Notification Center files a workflow push, which names no source or page itself. */
export function workflowPushTopic(
  data: Record<string, unknown> | undefined
): { source: "workflow"; href: string } | null {
  const href = workflowPushTapHref(data)
  return href ? { source: "workflow", href } : null
}
