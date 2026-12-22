/**
 * The watch: a poll trigger that wakes waiting deliveries.
 *
 * A delivery waits on things that do not announce themselves to this plugin
 * (an engine run settling, a person resuming the root or the project, a
 * merge, an outbound hold lifting), on answers whose announcement may have
 * been missed, and after a crash on nothing at all. Each tick reads what every
 * open delivery waits on and enqueues an `advance` for those that can move.
 * The wake-up's event id names what changed, so the same change wakes a
 * delivery once, and a later change wakes it again.
 *
 * A change is queued only while no advance for the delivery is queued or
 * running (that one takes it when it runs). An advance that gave up
 * (dead-lettered) without taking the change leaves it unconsumed, and the
 * queue answers a repeated event id with that dead record, so the event id
 * also names a window of `REQUEUE_INTERVALS` watch intervals: the change is
 * queued again in the next window, never more often than once per window.
 */
import type { BotDeliveryStatus } from "@cognia/plugin-sdk"

import { ADVANCE_EVENT_TYPE, TRIGGERS, type DeliveryEnv } from "./env"
import { planInputDigest } from "./plan"
import { resolveDeliveryTargetRoot } from "./readiness"
import {
  acceptanceRenewal,
  answerOf,
  isTerminalDelivery,
  needsDeliveryCleanup,
  type Delivery,
} from "./records"
import { ROOT_TERMINAL } from "./stages"

/** An active delivery with no live run on it this long has lost its run. */
export const STALL_MS = 10 * 60_000

/** Watch intervals per window in which one unconsumed change is queued once. */
export const REQUEUE_INTERVALS = 10

/** Queue states of an advance that may still run, and so take the change. */
const IN_FLIGHT: BotDeliveryStatus[] = ["pending", "leased", "running", "parked", "failed"]

/** Whether an advance for the delivery is queued or running now. */
export async function advanceInFlight(
  env: DeliveryEnv,
  delivery: Pick<Delivery, "id">
): Promise<boolean> {
  const queued = await env.ctx.bots.listDeliveries(env.run.runId, {
    resourceId: delivery.id,
    triggerId: TRIGGERS.advance,
    status: IN_FLIGHT,
    limit: 1,
  })
  return queued.length > 0
}

/** Why a delivery should take its next step now; `null` to leave it. */
export async function wakeReason(env: DeliveryEnv, delivery: Delivery): Promise<string | null> {
  const { ctx, run } = env
  const now = env.now()
  const tick = Math.floor(now / env.config.watchIntervalMs)
  if (isTerminalDelivery(delivery)) {
    if (!needsDeliveryCleanup(delivery)) return null
    if (delivery.lease) {
      const holder = await ctx.bots.getRunResult(run.runId, { runId: delivery.lease.runId })
      if (holder && !ROOT_TERMINAL.has(holder.status)) return null
    }
    // Stable reason key so `watchDeliveries`'s `REQUEUE_INTERVALS` window
    // governs backoff instead of firing every watch tick (R3-M6).
    return `cleanup:${delivery.pendingCleanup!.join(",")}`
  }
  const root = await ctx.executionRoots.get(delivery.rootId)
  if (!root || ROOT_TERMINAL.has(root.status)) return `root-ended:${root?.status ?? "missing"}`
  if (delivery.lease) {
    const holder = await ctx.bots.getRunResult(run.runId, { runId: delivery.lease.runId })
    if (holder && !ROOT_TERMINAL.has(holder.status)) return null
  }
  const wait = delivery.wait
  if (delivery.status === "active" || !wait) {
    return now - delivery.updatedAt >= STALL_MS ? `stalled:${delivery.updatedAt}` : null
  }
  switch (wait.kind) {
    case "decision": {
      const decision = await ctx.deliveryDecisions.get(delivery.rootId, wait.requestKey)
      if (!decision) return `decision-missing:${wait.requestKey}`
      if (answerOf(decision)) return `decision:${wait.requestKey}:${decision.status}`
      if (wait.decisionKind === "plan" && delivery.plan) {
        const issue = await ctx.issues.get(delivery.issueId)
        if (!issue) return `issue-missing:${delivery.issueId}`
        const [project, workspace] = await Promise.all([
          ctx.issues.getProject(issue.issueProjectId),
          ctx.project.getProject(issue.projectId),
        ])
        const target = resolveDeliveryTargetRoot(project, workspace)
        const liveDigest = planInputDigest({
          issue,
          project,
          ...(target.status === "resolved" ? { targetRoot: target.root } : {}),
        })
        if (liveDigest !== delivery.plan.inputDigest) {
          return `plan-stale:${liveDigest}`
        }
      }
      return null
    }
    case "run": {
      const issueRun = await ctx.issues.getRun(wait.issueRunId)
      if (!issueRun) return `run-missing:${wait.issueRunId}`
      return issueRun.status === "queued" || issueRun.status === "running"
        ? null
        : `run:${wait.issueRunId}:${issueRun.status}`
    }
    case "control":
      if (wait.reason === "paused") {
        return root.status === "paused" ? null : `resumed:${root.revision}`
      }
      return `retry:${tick}`
    case "project-paused": {
      const project = await ctx.issues.getProject(wait.issueProjectId)
      return project?.status === "paused" ? null : `project:${project?.updatedAt ?? "missing"}`
    }
    case "publish-retry":
      return `retry:${tick}`
    case "merge": {
      const changeset = await ctx.changesets.get(wait.changesetId)
      if (!changeset) return `changeset-missing:${wait.changesetId}`
      if (changeset.state === "merged") return `merged:${wait.changesetId}`
      // A newer head than the accepted one voids the acceptance.
      if (changeset.headSha !== delivery.acceptance?.headSha) return `head:${changeset.headSha}`
      // A new opinion voided it at the same head, and the person did not accept again.
      const renewal = await acceptanceRenewal(ctx, delivery)
      if (renewal?.status === "denied" || renewal?.status === "expired") {
        return `renewed:${renewal.decisionId}:${renewal.status}`
      }
      // If GitHub merged the PR but recording the local receipt failed, wake
      // advance so it can reconcile the remote merge into a local receipt.
      if (ctx.changesets.verifyPullRequest) {
        const verified = await ctx.changesets.verifyPullRequest(wait.changesetId).catch(() => null)
        if (verified?.outcome === "valid" && verified.state === "merged") {
          return `remote-merged:${wait.changesetId}:${verified.mergeSha ?? "done"}`
        }
      }
      return null
    }
  }
}

/** Queue an `advance` for the delivery. The same reason queues it once. */
export async function enqueueAdvance(
  env: DeliveryEnv,
  delivery: Pick<Delivery, "id">,
  reason: string
): Promise<void> {
  await env.ctx.bots.enqueue(env.run.runId, {
    triggerId: TRIGGERS.advance,
    eventId: `advance:${delivery.id}:${reason}`.slice(0, 300),
    type: ADVANCE_EVENT_TYPE,
    payload: { delivery: delivery.id },
    resource: { kind: "delivery", id: delivery.id },
  })
}

export interface WatchSummary {
  open: number
  /** Deliveries an advance is now queued for. */
  woken: string[]
  /** Deliveries with a change whose advance gave up; queued again next window. */
  deferred: string[]
  failed: string[]
}

export async function watchDeliveries(env: DeliveryEnv): Promise<WatchSummary> {
  const open = (await env.store.list()).filter(
    (delivery) => !isTerminalDelivery(delivery) || needsDeliveryCleanup(delivery)
  )
  const summary: WatchSummary = { open: open.length, woken: [], deferred: [], failed: [] }
  const window = Math.floor(env.now() / (env.config.watchIntervalMs * REQUEUE_INTERVALS))
  for (const delivery of open) {
    try {
      const reason = await wakeReason(env, delivery)
      if (!reason) continue
      if (await advanceInFlight(env, delivery)) continue
      await enqueueAdvance(env, delivery, `${reason}:${window}`)
      // The queue keeps one record per event id: count only what now waits to run.
      if (await advanceInFlight(env, delivery)) {
        summary.woken.push(delivery.id)
      } else {
        summary.deferred.push(delivery.id)
        env.run.log("warn", "An advance gave up before taking a change; queued again later", {
          delivery: delivery.id,
          reason,
        })
      }
    } catch (error) {
      // One delivery the host cannot read must not stop the others.
      summary.failed.push(delivery.id)
      env.run.log("warn", "Could not look at a delivery", {
        delivery: delivery.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return summary
}
