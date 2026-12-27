/**
 * `trigger.issue.event` runner: fans issue trail entries out to subscribed
 * workflows (spec 2026-09-06 D9).
 *
 * Subscribes `lib/issues/event-bus.ts`, which `appendIssueEvent` publishes
 * after each write commits, so a workflow never sees an entry that is not
 * in the trail. The node's `kinds` and `issueProjectId` params are the filter.
 *
 * An entry a workflow wrote (its actor names the workflow, also when an agent
 * step did the writing) never starts that workflow again.
 */

import { loggers } from "@cognia/logging"

import type { IssueEvent } from "@cognia/plugin-contract/types/issues/index"
import { workflowOfIssueActorId } from "./event-cause"
import {
  createFanOutState,
  disposeFanOut,
  fanOutTrigger,
  type TriggerFanOutState,
} from "./trigger-fan-out"

const log = loggers.scheduler

let state: TriggerFanOutState | null = null

async function onIssueEvent(event: IssueEvent): Promise<void> {
  const s = state
  if (!s || !s.active) return
  try {
    const { hasTriggerListener } = await import("./trigger-subscriptions")
    if (!hasTriggerListener("trigger.issue.event", event.kind)) return
    const { getIssue } = await import("@/lib/db/issues")
    const issue = await getIssue(event.issueId)
    if (!issue) return

    const author = "by" in event.payload ? workflowOfIssueActorId(event.payload.by?.id) : undefined
    await fanOutTrigger({
      state: s,
      kind: "trigger.issue.event",
      eventId: event.id,
      match: { issueEventKind: event.kind, issueProjectId: issue.issueProjectId },
      payload: {
        kind: event.kind,
        at: event.ts,
        eventId: event.id,
        issueId: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        status: issue.status,
        projectId: issue.projectId,
        issueProjectId: issue.issueProjectId,
        event: event.payload,
      },
      ...(author ? { causedBy: new Set([author]) } : {}),
    })
  } catch (error) {
    log.warn("issue-event-trigger: dispatch failed", {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** Subscribe the issue bus. Idempotent: disposes the previous runner first. */
export function initIssueEventTrigger(deps: { now?: () => number } = {}): void {
  if (typeof window === "undefined") return
  disposeIssueEventTrigger()
  const s = createFanOutState(deps.now ?? Date.now)
  state = s
  void import("@/lib/issues/event-bus")
    .then(({ onIssueEvent: subscribe }) => {
      if (!state || state !== s || !s.active) return
      s.unsubscribe = subscribe((event) => void onIssueEvent(event))
    })
    .catch((error) => {
      log.warn("issue-event-trigger: subscribe failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    })
}

/** Tear the runner down (unsubscribe from the bus). */
export function disposeIssueEventTrigger(): void {
  disposeFanOut(state)
  state = null
}

/** Test-only: drive one event through the runner without the live bus. */
export async function _injectIssueEventForTest(event: IssueEvent): Promise<void> {
  await onIssueEvent(event)
}
