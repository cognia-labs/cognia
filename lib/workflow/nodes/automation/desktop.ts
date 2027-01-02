/**
 * Revision-bound desktop workflow nodes.
 *
 * Workflows consume the same canonical app-session contract as the model and
 * Inspector. They may run while the Mac is unlocked, but expose no Locked Use
 * installation or unlock operation.
 */

import { computerUseTargetSchema } from "@/lib/automation/sandbox-target"
import { requireSentAction } from "@/lib/automation/action-outcome"
import { desktop, type CallContext } from "@/lib/automation/client"
import { helperDesktopLimit } from "@/lib/automation/desktop-window"
import type {
  ActionRequest,
  AppLocator,
  ElementHandle,
  EventKind,
  GetAppStateOptions,
  Locator,
  UiStateRevision,
} from "@/lib/automation/types"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import { DESKTOP_SUBJECT, whileActingOn } from "@/lib/workflow/runtime/event-cause"
import { registerNodeExecutor, type NodeObservation } from "../registry"

function stringParam(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function numberParam(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function objectParam<T>(params: Record<string, unknown>, key: string): T {
  const value = params[key]
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`action.desktop.${key} requires an object '${key}'`)
  }
  return value as T
}

async function callContext(ctx: StepExecutionContext): Promise<CallContext> {
  const target = computerUseTargetSchema.parse(ctx.params.target)
  // Work that was given one window uses it itself: a workflow it starts would
  // be a second hand on the mouse, and in any window (ADR-0290 §7).
  if (
    typeof target !== "object" &&
    (await helperDesktopLimit(ctx.origin?.sessionId)).desktopWindow === null
  ) {
    throw new Error(
      "This workflow was started by work that is limited to one window, so its steps may not use the desktop."
    )
  }
  return {
    surface: "workflow",
    ...(typeof target === "object" && { sandboxConnectionId: target.connectionId }),
    sessionKey: ctx.workflowId,
    // A workflow run is the authenticated automation turn. Single-use tokens
    // still require a new state read after each mutation.
    turnKey: ctx.runId,
  }
}

function defaultSessionId(ctx: StepExecutionContext): string {
  return `workflow:${ctx.workflowId}:${ctx.runId}`
}

/**
 * The desktop has moved on by the time a stopped run goes on: look again. Every
 * look takes the signal of the step, so stopping the run takes back one that
 * still waits for an answer.
 */
const observes: NodeObservation = { record: (output) => output }

registerNodeExecutor({
  kind: "action.desktop.listApps",
  typeVersion: 1,
  observes,
  execute: async (ctx) => ({
    output: { apps: await desktop.listApps(await callContext(ctx), ctx.signal) },
  }),
})

// With `allowLaunch` this also starts an application, and may be repeated all
// the same: the Host starts it once and then goes on looking for it
// (`platform/shared/launch.rs`), and starts nothing once the step was stopped.
registerNodeExecutor({
  kind: "action.desktop.getAppState",
  typeVersion: 1,
  observes: {
    record: (output) => {
      const { turnToken: _expired, screenshot, ...state } = output as UiStateRevision
      return { ...state, screenshot: screenshot && { ...screenshot, bytes: "" } }
    },
  },
  execute: async (ctx) => {
    const locator = objectParam<AppLocator>(ctx.params, "locator")
    const options = (ctx.params.options as GetAppStateOptions | undefined) ?? {}
    const sessionId = stringParam(ctx.params, "sessionId") ?? defaultSessionId(ctx)
    const state = await desktop.getAppState(
      sessionId,
      locator,
      options,
      await callContext(ctx),
      ctx.signal
    )
    return { output: state }
  },
})

registerNodeExecutor({
  kind: "action.desktop.queryElements",
  typeVersion: 1,
  observes,
  // A failed revision-bound request needs a fresh observation, not replay.
  retryable: false,
  execute: async (ctx) => {
    const sessionId = stringParam(ctx.params, "sessionId")
    const lineageId = stringParam(ctx.params, "lineageId")
    const revision = numberParam(ctx.params, "revision")
    if (!sessionId || !lineageId || revision === undefined) {
      throw new Error("action.desktop.queryElements requires sessionId, lineageId, and revision")
    }
    const locator = (ctx.params.locator as Locator | undefined) ?? {}
    const limit = numberParam(ctx.params, "limit")
    const nodes = await desktop.queryElements(
      { sessionId, lineageId, revision },
      locator,
      limit,
      await callContext(ctx),
      ctx.signal
    )
    return { output: { nodes } }
  },
})

registerNodeExecutor({
  kind: "action.desktop.expandElement",
  typeVersion: 1,
  observes,
  retryable: false,
  execute: async (ctx) => {
    const handle = objectParam<ElementHandle>(ctx.params, "handle")
    const continuationToken =
      typeof ctx.params.continuationToken === "string" ? ctx.params.continuationToken : null
    const page = await desktop.expandElement(
      handle,
      continuationToken,
      numberParam(ctx.params, "limit"),
      await callContext(ctx),
      ctx.signal
    )
    return { output: page }
  },
})

registerNodeExecutor({
  kind: "action.desktop.performAction",
  typeVersion: 1,
  // Delivery may precede a lost reply. Never repeat an uncertain OS action.
  retryable: false,
  execute: async (ctx) => {
    const request = objectParam<ActionRequest>(ctx.params, "request")
    const context = await callContext(ctx)
    // What this moves on the desktop comes back as events that name nobody.
    const result = await whileActingOn(DESKTOP_SUBJECT, ctx.workflowId, () =>
      desktop.performAction(request, context, ctx.signal)
    )
    // What was not sent, or may not have been, fails the step: the node's
    // onError and its error edge are where the author says how to go on.
    return { output: { ...result, outcome: requireSentAction(result) } }
  },
})

registerNodeExecutor({
  kind: "trigger.desktop.event",
  typeVersion: 1,
  execute: async (ctx) => {
    const kinds = (Array.isArray(ctx.params.kinds) ? ctx.params.kinds : []) as EventKind[]
    return {
      output: {
        kinds,
        firedAt: ctx.trigger.originAt,
        payload: ctx.trigger.payload,
      },
    }
  },
})
