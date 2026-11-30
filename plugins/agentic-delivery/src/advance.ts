/**
 * One pass over a delivery: claim it, then take stages until it waits or ends.
 *
 * Before every stage the root's control state is read (ADR-0264 §8): a root a
 * person paused holds the delivery where it is, and a root that ended or an
 * issue a person deleted ends it. A root that settled on this delivery's own
 * receipt is the exception: the completion still has the issue to finish.
 * One run advances a delivery at a time: the advance trigger serialises on
 * the delivery, and the record's lease keeps a person's Run press or a
 * late wake-up off a delivery another live run holds (a run parked on a
 * decision still holds it).
 */
import type { PluginExecutionRoot } from "@cognia/plugin-sdk"

import type { DeliveryEnv } from "./env"
import { endDelivery, record, save, waitFor } from "./ops"
import { isTerminalDelivery, type Delivery, type DeliveryStatus } from "./records"
import { ROOT_TERMINAL, STAGES } from "./stages"
import type { DeliveryStage } from "./template"

/** Stages one pass takes at most; a loop past this is a bug, not progress. */
export const MAX_STAGES_PER_PASS = 24

export interface AdvanceSummary {
  outcome: "advanced" | "missing" | "busy" | "ended"
  deliveryId: string
  status?: DeliveryStatus
  stage?: DeliveryStage
  waitingOn?: string
}

/**
 * The root settled because this delivery closed its obligation with its own
 * receipt: a run that died after that write still has the issue to move to
 * Done, so the completion stage runs instead of ending the delivery as
 * stopped.
 */
function closedByThisDelivery(delivery: Delivery, root: PluginExecutionRoot): boolean {
  const closed = root.completionObligation?.closed
  return (
    delivery.stage === "complete" &&
    root.status === "completed" &&
    closed !== undefined &&
    closed.kind === delivery.receipt?.kind &&
    closed.ref === delivery.receipt.ref
  )
}

/** Take the lease unless another live run holds it. */
async function claim(env: DeliveryEnv, delivery: Delivery): Promise<Delivery | null> {
  const holder = delivery.lease?.runId
  if (holder && holder !== env.run.runId) {
    const other = await env.ctx.bots.getRunResult(env.run.runId, { runId: holder })
    if (other && !ROOT_TERMINAL.has(other.status)) return null
  }
  return save(env, delivery, { lease: { runId: env.run.runId, at: env.now() } })
}

export async function advanceDelivery(
  env: DeliveryEnv,
  deliveryId: string
): Promise<AdvanceSummary> {
  const found = await env.store.get(deliveryId)
  if (!found) return { outcome: "missing", deliveryId }
  if (isTerminalDelivery(found)) {
    return { outcome: "ended", deliveryId, status: found.status, stage: found.stage }
  }
  let delivery = await claim(env, found)
  if (!delivery) return { outcome: "busy", deliveryId, status: found.status, stage: found.stage }

  for (let taken = 0; ; taken++) {
    if (taken >= MAX_STAGES_PER_PASS) {
      await record(env, delivery, "pass-limit", `${env.run.runId}:${delivery.stage}`)
      break
    }
    const root = await env.ctx.executionRoots.get(delivery.rootId)
    if (!root || (ROOT_TERMINAL.has(root.status) && !closedByThisDelivery(delivery, root))) {
      delivery = (
        await endDelivery(env, delivery, "stopped", root ? `root-${root.status}` : "root-missing")
      ).delivery
      break
    }
    if (root.status === "paused") {
      delivery = (await waitFor(env, delivery, { kind: "control", reason: "paused" })).delivery
      break
    }
    // A person deleted the issue (its run was cancelled first): there is
    // nothing left to deliver, and nobody to ask about retrying it.
    if (!(await env.ctx.issues.get(delivery.issueId))) {
      delivery = (await endDelivery(env, delivery, "stopped", "issue-missing")).delivery
      break
    }
    env.run.progress({ message: `${delivery.issueIdentifier}: ${delivery.stage}` })
    const result = await STAGES[delivery.stage](env, delivery)
    delivery = result.delivery
    if (result.next !== "continue") break
  }

  // The pass is over: release the lease so the next wake-up can take it.
  if (!isTerminalDelivery(delivery) && delivery.lease?.runId === env.run.runId) {
    delivery = await save(env, delivery, { lease: undefined })
  }
  return {
    outcome: isTerminalDelivery(delivery) ? "ended" : "advanced",
    deliveryId,
    status: delivery.status,
    stage: delivery.stage,
    ...(delivery.wait ? { waitingOn: delivery.wait.kind } : {}),
  }
}
