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
 */
import { ADVANCE_EVENT_TYPE, TRIGGERS, type DeliveryEnv } from "./env"
import { answerOf, isTerminalDelivery, type Delivery } from "./records"
import { ROOT_TERMINAL } from "./stages"

/** An active delivery with no live run on it this long has lost its run. */
export const STALL_MS = 10 * 60_000

/** Why a delivery should take its next step now; `null` to leave it. */
export async function wakeReason(env: DeliveryEnv, delivery: Delivery): Promise<string | null> {
  const { ctx, run } = env
  if (isTerminalDelivery(delivery)) return null
  const root = await ctx.executionRoots.get(delivery.rootId)
  if (!root || ROOT_TERMINAL.has(root.status)) return `root-ended:${root?.status ?? "missing"}`
  if (delivery.lease) {
    const holder = await ctx.bots.getRunResult(run.runId, { runId: delivery.lease.runId })
    if (holder && !ROOT_TERMINAL.has(holder.status)) return null
  }
  const now = env.now()
  const wait = delivery.wait
  if (delivery.status === "active" || !wait) {
    return now - delivery.updatedAt >= STALL_MS ? `stalled:${delivery.updatedAt}` : null
  }
  const tick = Math.floor(now / env.config.watchIntervalMs)
  switch (wait.kind) {
    case "decision": {
      const decision = await ctx.deliveryDecisions.get(delivery.rootId, wait.requestKey)
      if (!decision) return `decision-missing:${wait.requestKey}`
      return answerOf(decision) ? `decision:${wait.requestKey}:${decision.status}` : null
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
      return changeset.headSha !== delivery.acceptance?.headSha ? `head:${changeset.headSha}` : null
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
  woken: string[]
  failed: string[]
}

export async function watchDeliveries(env: DeliveryEnv): Promise<WatchSummary> {
  const open = (await env.store.list()).filter((delivery) => !isTerminalDelivery(delivery))
  const summary: WatchSummary = { open: open.length, woken: [], failed: [] }
  for (const delivery of open) {
    try {
      const reason = await wakeReason(env, delivery)
      if (!reason) continue
      await enqueueAdvance(env, delivery, reason)
      summary.woken.push(delivery.id)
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
