/**
 * What every stage runs with: the plugin context, the Bot run advancing the
 * delivery, the delivery store and the installation's settings.
 */
import type { BotRunContextV1, PluginContext } from "@cognia/plugin-sdk"

import type { DeliveryConfig } from "./config"
import type { DeliveryStore } from "./records"

export interface DeliveryEnv {
  ctx: PluginContext
  run: BotRunContextV1
  store: DeliveryStore
  config: DeliveryConfig
  now: () => number
}

/** The plugin's own event namespace (the host refuses any other). */
export const PLUGIN_ID = "agentic-delivery"

/** The Bot event a settled delivery decision arrives as. */
export const DECISION_EVENT_TYPE = `${PLUGIN_ID}.decision`

/** Self-enqueued work asking a delivery to take its next step. */
export const ADVANCE_EVENT_TYPE = `${PLUGIN_ID}.advance`

export const TRIGGERS = {
  start: "start",
  advance: "advance",
  decided: "decided",
  watch: "watch",
} as const

export function translate(
  env: Pick<DeliveryEnv, "ctx">,
  key: string,
  params?: Record<string, string | number>
): string {
  return env.ctx.i18n.t(key, params)
}
