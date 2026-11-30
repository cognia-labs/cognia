import {
  definePlugin,
  definePluginManifest,
  type BotHandlerV1,
  type PluginBotDef,
  type PluginContext,
} from "@cognia/plugin-sdk"

import manifestJson from "../plugin.json"
import { getActiveContext, setActiveContext } from "./active"
import { configSchema, DELIVERY_PROFILES } from "./config"
import { DECISION_EVENT_TYPE, TRIGGERS } from "./env"
import { handleDeliveryRun } from "./handler"

export const deliveryBotDef = {
  id: "delivery",
  name: "Agentic Delivery",
  version: "0.1.0",
  description:
    "Advance local issues through readiness, an approved plan, an agent or Squad run in an isolated worktree, review and checks, a pull request and a person's acceptance.",
  executor: "handler",
  entry: "dist/index.js",
  export: "agenticDelivery",
  triggers: [
    // First manual trigger: the console's Run button defaults to it.
    {
      id: TRIGGERS.start,
      kind: "manual",
      label: "Start a delivery",
      labelKey: "trigger.start",
      concurrencyKey: "delivery-start",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["issue"],
        properties: {
          issue: {
            type: "string",
            title: "Issue",
            description: "The issue's identifier (MERC-12) or id.",
            minLength: 1,
            maxLength: 200,
          },
          profile: {
            type: "string",
            title: "Completion",
            enum: [...DELIVERY_PROFILES],
            description: "Leave empty to use the installation's setting.",
          },
        },
      },
    },
    {
      id: TRIGGERS.advance,
      kind: "manual",
      label: "Advance a delivery",
      labelKey: "trigger.advance",
      // One run per delivery at a time; a run parked on a person keeps it.
      concurrencyKey: "delivery:{{resource.id}}",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["delivery"],
        properties: {
          delivery: { type: "string", title: "Delivery", minLength: 1, maxLength: 200 },
        },
      },
    },
    {
      id: TRIGGERS.decided,
      kind: "event",
      source: "bot",
      types: [DECISION_EVENT_TYPE],
      label: "Decision answered",
      labelKey: "trigger.decided",
      // No `correlationKey`: the host already correlates each answer with the
      // request key a waiting run named, and a template here would replace it.
      concurrencyKey: "delivery-decided",
    },
    {
      id: TRIGGERS.watch,
      kind: "poll",
      label: "Watch deliveries",
      labelKey: "trigger.watch",
      everyMs: 60_000,
      everyMsConfigKey: "watchIntervalMs",
      enabledByDefault: true,
    },
  ],
  policy: {
    // Engines edit files in the delivery's worktree; everything outbound
    // (the push, the pull request, the merge) passes the host's own gates.
    maxAuthority: "acceptEdits",
    maxAutonomy: "autopilot",
    maxConcurrentRuns: 4,
    // Time spent running, not waiting on a person: a pass is short.
    maxRunDurationMs: 1_800_000,
    allowSelfTriggering: false,
  },
  configSchema,
} satisfies PluginBotDef

/**
 * `plugin.json` holds identity, permissions, tables and translations; the Bot
 * definition is authored here next to its handler. `build.mjs` regenerates
 * `plugin.json` from this merge so the installed manifest and the module
 * cannot drift.
 */
export const manifest = definePluginManifest({
  ...manifestJson,
  bots: [deliveryBotDef],
})

export function createAgenticDelivery(context: PluginContext): BotHandlerV1 {
  return (run) => handleDeliveryRun(context, run)
}

export const agenticDelivery: BotHandlerV1 = async (run) => {
  const context = getActiveContext()
  if (!context) throw new Error("Agentic Delivery is not active")
  return createAgenticDelivery(context)(run)
}

// The rail view and the issue markers. The host loads them from this entry,
// so they share the activation's context (`active.ts`).
export { DeliveryView } from "./ui/delivery-view"
export { DeliveryIssueBadge, DeliveryIssuePanel } from "./ui/issue-markers"

export default definePlugin({
  manifest,
  activate: (context) => {
    setActiveContext(context)
  },
  deactivate: () => {
    setActiveContext(null)
  },
})
