/**
 * The answer to a webhook request the router holds open for a run's reply.
 *
 * `io.webhook.respond` answers the request that started its run by itself. This
 * covers what the step cannot do:
 *
 *   - A repeated delivery joins the run its first one started, and gets the
 *     reply that run wrote: the moment it is written, or from the run's history
 *     when the run has long ended. The history is the record, so a reply lasts
 *     as long as the run does. After that the answer is only how the run ended.
 *   - A run that ends without a reply. One that ended well gets the trigger's
 *     configured response, one that failed or was cancelled a 502 that names
 *     the run.
 *
 * A run that is still going when the trigger's wait is over is the router's to
 * answer: 504 with the run id.
 */

import { liveQuery } from "dexie"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { getDb } from "@/lib/db/schema"
import { WEBHOOK_REPLY_WAIT_MS } from "@/lib/workflow/definition/webhook-reply"
import { isRunSettled } from "./await-run"
import { listRunEvents, stepResultOf } from "./event-log"

export interface WebhookReply {
  status: number
  body: string
  headers: Record<string, string>
}

/**
 * Marks a reply that says only that the run ended well and wrote none, so the
 * router answers with the trigger's configured response. Read by
 * `webhook_router.rs`.
 */
export const WEBHOOK_RUN_ENDED_HEADER = "x-cognia-run-ended"

/** The largest reply sent again for a repeated delivery; the router's request cap. */
export const MAX_REPEATED_REPLY_BYTES = 1024 * 1024

export function webhookJsonReply(status: number, body: Record<string, unknown>): WebhookReply {
  return {
    status,
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  }
}

/** The first reply the run wrote: the one its own caller got. */
async function writtenReply(run: WorkflowRunRow): Promise<WebhookReply | undefined> {
  const replySteps = new Set(
    run.workflowSnapshot.nodes
      .filter((node) => node.type === "io.webhook.respond")
      .map((node) => node.id)
  )
  if (replySteps.size === 0) return undefined
  for (const event of await listRunEvents(run.id, "step_completed")) {
    if (!event.stepId || !replySteps.has(event.stepId)) continue
    const output = stepResultOf(event)?.output as Partial<WebhookReply> | undefined
    // A step whose failure the workflow handles completes with that failure.
    if (typeof output?.status !== "number" || !output.headers) continue
    const body: unknown = output.body
    return {
      status: output.status,
      body: typeof body === "string" ? body : JSON.stringify(body ?? null),
      headers: output.headers,
    }
  }
  return undefined
}

/** What a run ended as, for a caller that gets no reply from it. */
function unansweredReply(
  runId: string,
  outcome: WorkflowRunRow["status"] | undefined
): WebhookReply {
  const cancelled = outcome === "cancelled"
  return webhookJsonReply(502, {
    error: `the workflow run ${cancelled ? "was cancelled" : "failed"} before it replied`,
    code: cancelled ? "run-cancelled" : "run-failed",
    runId,
  })
}

/** Admission writes the run row, so a missing one is a deleted one. */
async function deletedRunReply(runId: string): Promise<WebhookReply> {
  const invocation = await getDb().workflowInvocations.where("runId").equals(runId).first()
  const outcome = invocation?.outcome
  if (outcome === "failed" || outcome === "cancelled") return unansweredReply(runId, outcome)
  return outcome === "succeeded"
    ? webhookJsonReply(200, { status: "succeeded", code: "run-history-deleted", runId })
    : webhookJsonReply(410, {
        error: "the history of this workflow run was deleted",
        code: "run-history-deleted",
        runId,
      })
}

async function replyOf(runId: string, repeated: boolean): Promise<WebhookReply | undefined> {
  const run = await getDb().workflowRuns.get(runId)
  if (!run) return deletedRunReply(runId)
  const ended = isRunSettled(run)
  // While the run goes on, its own caller is answered by the step itself.
  const written = repeated || ended ? await writtenReply(run) : undefined
  if (written) {
    if (!repeated || new TextEncoder().encode(written.body).length <= MAX_REPEATED_REPLY_BYTES) {
      return written
    }
    return webhookJsonReply(409, {
      error: "the reply to this delivery is too large to send again",
      code: "reply-too-large",
      runId,
    })
  }
  if (!ended) return undefined
  if (run.status === "succeeded") {
    return { status: 200, body: "", headers: { [WEBHOOK_RUN_ENDED_HEADER]: runId } }
  }
  return unansweredReply(runId, run.status)
}

/**
 * Resolves with the answer of a held request once the run has one, or with
 * nothing when the router has stopped waiting for it.
 */
export function waitForWebhookReply(
  runId: string,
  repeated: boolean,
  waitMs: number = WEBHOOK_REPLY_WAIT_MS.max
): Promise<WebhookReply | undefined> {
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void) => {
      clearTimeout(timer)
      subscription.unsubscribe()
      settle()
    }
    const timer = setTimeout(() => finish(() => resolve(undefined)), waitMs)
    const subscription = liveQuery(() => replyOf(runId, repeated)).subscribe({
      next: (reply) => {
        if (reply) finish(() => resolve(reply))
      },
      error: (error) => finish(() => reject(error)),
    })
  })
}
