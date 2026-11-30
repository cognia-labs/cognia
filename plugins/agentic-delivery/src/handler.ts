/**
 * The Bot handler: one entry for the four triggers.
 *
 * - `start` (manual): a person starts a delivery for an issue (P01); its
 *   first steps are queued as an `advance`.
 * - `advance` (manual): take a delivery's next steps. Queued by this Bot
 *   itself when something it waits on changed; a person may press it to
 *   retry a delivery by hand.
 * - `decided` (event): a person answered a decision while no run was waiting
 *   for it; queues an `advance` for that delivery.
 * - `watch` (poll): wakes waiting deliveries (`watch.ts`).
 */
import type { BotHandlerResultV1, BotRunContextV1, PluginContext } from "@cognia/plugin-sdk"

import { advanceDelivery, type AdvanceSummary } from "./advance"
import { parseConfig, type DeliveryConfig } from "./config"
import { DECISION_EVENT_TYPE, TRIGGERS, translate, type DeliveryEnv } from "./env"
import { parseStartInput, startDelivery } from "./intake"
import { deliveryStoreOf, isTerminalDelivery } from "./records"
import { enqueueAdvance, watchDeliveries } from "./watch"

function advanceSummary(env: DeliveryEnv, result: AdvanceSummary): BotHandlerResultV1 {
  const key =
    result.outcome === "missing" || result.outcome === "busy"
      ? `result.advance.${result.outcome}`
      : `result.status.${result.status ?? "active"}`
  return {
    summary: translate(env, key, { stage: result.stage ?? "", delivery: result.deliveryId }),
    output: result,
  }
}

export async function handleDeliveryRun(
  ctx: PluginContext,
  run: BotRunContextV1
): Promise<BotHandlerResultV1> {
  let config: DeliveryConfig
  try {
    config = parseConfig(run.config)
  } catch (error) {
    return {
      summary: ctx.i18n.t("result.badConfig"),
      output: {
        status: "needs_setup",
        error: error instanceof Error ? error.message : String(error),
      },
    }
  }
  const env: DeliveryEnv = {
    ctx,
    run,
    store: deliveryStoreOf(ctx.dexie),
    config,
    now: () => Date.now(),
  }

  switch (run.event.triggerId) {
    case TRIGGERS.start: {
      // A delivery is a person's call: never one this Bot's own runs make.
      if (run.event.provenance.selfProduced) {
        return {
          summary: translate(env, "result.start.selfProduced"),
          output: { status: "refused", reason: "self-produced" },
        }
      }
      const input = parseStartInput(run.event.payload)
      if (!input) {
        return {
          summary: translate(env, "result.start.invalid-input"),
          output: { status: "refused", reason: "invalid-input" },
        }
      }
      const intake = await startDelivery(env, input)
      if (intake.outcome === "refused") {
        return {
          summary: translate(env, `result.start.${intake.reason}`),
          output: { status: "refused", reason: intake.reason },
        }
      }
      if (intake.outcome === "exists") {
        return {
          summary: translate(env, "result.start.exists", {
            identifier: intake.delivery.issueIdentifier,
          }),
          output: { status: "exists", deliveryId: intake.delivery.id },
        }
      }
      // The delivery advances under its own serialisation key, not this
      // trigger's: a start parked on a person must not hold up other starts.
      await enqueueAdvance(env, intake.delivery, "started")
      return {
        summary: translate(env, "result.start.started", {
          identifier: intake.delivery.issueIdentifier,
        }),
        output: { status: "started", deliveryId: intake.delivery.id },
      }
    }
    case TRIGGERS.advance: {
      const payload = run.event.payload as { delivery?: unknown } | null
      const deliveryId = typeof payload?.delivery === "string" ? payload.delivery.trim() : ""
      if (!deliveryId) {
        return {
          summary: translate(env, "result.advance.invalid-input"),
          output: { status: "refused", reason: "invalid-input" },
        }
      }
      return advanceSummary(env, await advanceDelivery(env, deliveryId))
    }
    case TRIGGERS.decided: {
      // The host routes only this plugin's own namespace here; the payload is
      // still read defensively and only names which delivery to look at.
      const payload = run.event.payload as { runId?: unknown; interruptId?: unknown } | null
      if (run.event.type !== DECISION_EVENT_TYPE || typeof payload?.runId !== "string") {
        return { summary: translate(env, "result.decided.ignored"), output: { status: "ignored" } }
      }
      const delivery = await env.store.forRoot(payload.runId)
      if (!delivery || isTerminalDelivery(delivery)) {
        return { summary: translate(env, "result.decided.ignored"), output: { status: "ignored" } }
      }
      const interruptId = typeof payload.interruptId === "string" ? payload.interruptId : "answer"
      await enqueueAdvance(env, delivery, `decision:${interruptId}`)
      return {
        summary: translate(env, "result.decided.queued", { identifier: delivery.issueIdentifier }),
        output: { status: "queued", deliveryId: delivery.id },
      }
    }
    case TRIGGERS.watch: {
      const watched = await watchDeliveries(env)
      return {
        summary: translate(env, "result.watch", {
          open: watched.open,
          woken: watched.woken.length,
        }),
        output: watched,
      }
    }
    default:
      return { summary: translate(env, "result.unknownTrigger"), output: { status: "ignored" } }
  }
}
