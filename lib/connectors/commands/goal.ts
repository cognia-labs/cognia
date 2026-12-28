/**
 * Connector-side `/goal` handling (ADR-0019 → IM inbound).
 *
 * An inbound `/goal <sub> …` control command is routed here from
 * `commands/dispatch.ts` (Step 9.5). We reuse the shared slash-action
 * `dispatchGoalSubcommand` (create/status/show/pause/resume/stop/update, plus
 * the stop aliases) so the subcommand grammar + card copy stay identical to the
 * desktop composer. Because an IM session has no chat hook to pump the loop, we
 * then start a HEADLESS driver (`runGoalLoopHeadless`) that runs each turn and
 * posts its reply back to the conversation via `enqueueOutbound`.
 *
 * Guard: the v49 `allowGoalDriving` opt-in is enforced inside
 * `GoalRuntime.createGoal`, which throws `GoalImBlocked` for an IM-bound
 * session that hasn't opted in — mapped here to a bilingual "enable it in the
 * app" reply.
 *
 * Tool approvals: the driver's turns ask the conversation, like its other
 * turns (`runtime.ts`): an Allow / Deny / Allow-for-session card for whoever
 * sent `/goal`. A Deny is a decision the model sees; a card nobody answers
 * pauses the goal `needs_approval`.
 *
 * Availability: this runs wherever the connector runtime runs — desktop (all
 * channels) and `cli serve` (webhook-transport channels only). The Capacitor
 * mobile shell has no connector runtime, so IM goals are desktop/CLI-only.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import type {
  ConversationDeliveryTarget,
  NormalizedInboundEvent,
} from "@cognia/plugin-contract/types/connectors/event"
import type { ChatSession, AppSettings } from "@cognia/agent-config-types"
import type { Goal, GoalStatus } from "@cognia/plugin-contract/types/goal"
import type { SlashContext } from "@/lib/slash-commands/builtin"
import { isTerminalGoalStatus } from "@cognia/plugin-contract/types/goal"
import { deliveryTargetFromEvent } from "@cognia/plugin-contract/types/connectors/event"
import { getGoalRuntime, GoalImBlocked } from "@/lib/goal/runtime"
import { dispatchGoalSubcommand, type GoalCommandResult } from "@/lib/slash-commands/actions/goal"
import type {
  runGoalLoopHeadless,
  GoalPermissionResponder,
} from "@/lib/scheduler/executors/goal-headless-runner"
import { safeSendPrompt } from "@/lib/connectors/ai-loop/safe-send-prompt"
import { enqueueGoverned as enqueueOutbound } from "@/lib/connectors/delivery-gateway"
import { appendAudit } from "@/lib/connectors/audit"
import { watchReplyStop, type ReplyStopReason } from "@/lib/connectors/held-reply"
import {
  CONNECTOR_TURN_TIMEOUT_MS,
  makeImPermissionResponder,
} from "@/lib/connectors/hitl/tool-approval"
import { readForResolution } from "@/lib/db/conversation-overrides"
import { hasNoLeakingPii } from "@cognia/redact"
import { newIdempotencyKey } from "@cognia/plugin-contract/types/connectors/outbound"
import { useSettingsStore } from "@/stores/settings"
import { renderGoalBlocked, renderGoalUsage } from "./render"
import { loggers } from "@cognia/logging"

const log = loggers.scheduler

type ReplyKind = "applied" | "denied" | "unknown"
type ReplyFn = (text: string, kind: ReplyKind, extra?: Record<string, unknown>) => Promise<void>

export interface HandleGoalCommandInput {
  event: NormalizedInboundEvent
  /** Text after the `/goal` token (the subcommand + its argument). */
  arg: string
  /** Resolve (creating if needed) the conversation's active session. */
  ensureSession: () => Promise<ChatSession>
  /** Post a confirmation back to the conversation (shared with dispatch.ts). */
  reply: ReplyFn
  deps?: GoalCommandDeps
}

export interface GoalCommandDeps {
  dispatch?: typeof dispatchGoalSubcommand
  getOpenGoal?: (sessionId: string) => Promise<Goal | undefined>
  startDriver?: (args: ConnectorGoalDriverArgs) => void
  appSettings?: AppSettings | null
}

/**
 * Route one inbound `/goal …` command: apply it via the shared slash action,
 * reply, and — when it left an active goal — ensure a headless driver is
 * running for it.
 */
export async function handleGoalCommand(input: HandleGoalCommandInput): Promise<void> {
  const { event, arg, ensureSession, reply } = input
  const dispatch = input.deps?.dispatch ?? dispatchGoalSubcommand
  const getOpenGoal =
    input.deps?.getOpenGoal ?? ((id: string) => getGoalRuntime().getOpenGoalForSession(id))
  const startDriver = input.deps?.startDriver ?? startConnectorGoalDriver
  const appSettings = input.deps?.appSettings ?? useSettingsStore.getState().settings ?? null

  const session = await ensureSession()
  const ctx = makeInertSlashContext(arg, session.id)

  let result: GoalCommandResult | null
  try {
    result = await dispatch(ctx)
  } catch (err) {
    if (err instanceof GoalImBlocked) {
      await reply(renderGoalBlocked(), "denied", { reason: "goal_im_blocked" })
      return
    }
    throw err
  }

  // L03: Decouple driver startup from ack enqueue failure. Even if posting the
  // confirmation fails (e.g. rate limit or transient queue error), an active
  // goal persisted by `dispatch(ctx)` must still acquire a headless driver.
  let replyError: unknown
  try {
    await reply(result?.system ?? renderGoalUsage(), "applied")
  } catch (err) {
    replyError = err
  }

  // An IM session has no chat hook, so ensure a headless driver is pumping any
  // active goal. `startConnectorGoalDriver` is idempotent for the same live
  // generation and queues a clean handoff if a superseded driver is still exiting.
  const goal = await getOpenGoal(session.id)
  if (goal?.status === "active") {
    startDriver({
      adapterId: event.adapterId,
      conversationKey: event.conversationKey,
      conversationRef: event.conversationRef,
      sessionId: session.id,
      goalId: goal.id,
      goalGenerationId: goal.generationId,
      appSettings,
      initiatorUserId: event.sender.remoteUserId,
      deliveryTarget: deliveryTargetFromEvent(event),
    })
  }
  if (replyError) {
    log?.warn?.("Connector /goal confirmation reply failed after state update", {
      sessionId: session.id,
      goalId: goal?.id,
      error: replyError instanceof Error ? replyError.message : String(replyError),
    })
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Headless driver — one per active goal, owned by the connector runtime.
// ─────────────────────────────────────────────────────────────────────────────

export interface ConnectorGoalDriverArgs {
  adapterId: string
  conversationKey: string
  conversationRef: NormalizedInboundEvent["conversationRef"]
  sessionId: string
  goalId: string
  /** Optional goal generation snapshot so pause/resume hands off cleanly past an exiting driver (L03). */
  goalGenerationId?: string
  appSettings: AppSettings | null
  /**
   * remoteUserId of whoever sent the `/goal` command that started this
   * driver. Scopes the approval card's buttons to them (or a configured
   * operator), as `runtime.ts` does for the sender of an ordinary turn.
   * Absent → operators-only scope.
   */
  initiatorUserId?: string
  /** Where that `/goal` message arrived. The approval card is delivered there. */
  deliveryTarget?: ConversationDeliveryTarget
}

export interface ConnectorGoalDriverDeps {
  run?: typeof runGoalLoopHeadless
  enqueue?: typeof enqueueOutbound
  signal?: AbortSignal
  makeResponder?: typeof makeImPermissionResponder
  readOverride?: typeof readForResolution
}

export interface ConnectorGoalDriverRoute {
  adapterId: string
  conversationKey: string
  conversationRef: NormalizedInboundEvent["conversationRef"]
  initiatorUserId?: string
  deliveryTarget?: ConversationDeliveryTarget
}

interface ActiveConnectorGoalDriver {
  sessionId: string
  route: ConnectorGoalDriverRoute
  /** Go on in another conversation, under that one's settings. */
  moveTo(next: ConnectorGoalDriverRoute): void
  controller: AbortController
  externalSignal?: AbortSignal
  goalGenerationId?: string
  pendingRestart?: { args: ConnectorGoalDriverArgs; deps: ConnectorGoalDriverDeps }
}

/** Goal ids with a live driver and their mutable delivery route — guards against double-driving and enables cross-channel `/resume` retargeting. */
const runningDrivers = new Map<string, ActiveConnectorGoalDriver>()

/** Retarget an active IM goal driver to a new private DM after cross-channel `/resume`. */
export function retargetConnectorGoalDriver(
  goalId: string,
  next: ConnectorGoalDriverRoute
): boolean {
  const active = runningDrivers.get(goalId)
  if (!active) return false
  active.moveTo(next)
  return true
}

/** Retarget all active IM goal drivers belonging to `sessionId`. */
export function retargetConnectorGoalDriversForSession(
  sessionId: string,
  next: ConnectorGoalDriverRoute
): number {
  let updated = 0
  for (const active of runningDrivers.values()) {
    if (active.sessionId !== sessionId) continue
    active.moveTo(next)
    updated += 1
  }
  return updated
}

/**
 * Start (idempotently) a headless driver for `goalId`. Each completed turn's
 * assistant text is posted back to the conversation; the loop honors the
 * pacing gate (quiet-hours / interval / manual-hold) and exits on any terminal
 * or externally-paused status.
 *
 * A tool that needs approval is asked for in the conversation, the same way
 * an ordinary IM turn asks (`makeImPermissionResponder`): `yolo` mode or an
 * earlier "allow for session" approves it outright, otherwise an Allow / Deny
 * / Allow-for-session card goes to the conversation, answerable by the
 * `/goal` sender or an operator, and the turn waits for the tap. Turns get
 * the connector turn timeout so that wait can resolve. An Allow or Deny is a
 * decision and the loop carries on. When a person takes the conversation over
 * or turns its connection off, the turn stops and the goal is paused; whoever
 * wants it to go on resumes it. A card that could not be shown, or that
 * expired untapped, is handed to the runner's unattended responder: the tool
 * is denied, the goal pauses `needs_approval`, and the conversation is told
 * which tools.
 */
export function startConnectorGoalDriver(
  args: ConnectorGoalDriverArgs,
  deps: ConnectorGoalDriverDeps = {}
): void {
  const existing = runningDrivers.get(args.goalId)
  if (existing) {
    const generationChanged =
      args.goalGenerationId !== undefined &&
      existing.goalGenerationId !== undefined &&
      args.goalGenerationId !== existing.goalGenerationId
    const exiting = existing.controller.signal.aborted || existing.externalSignal?.aborted === true
    if (generationChanged || exiting) {
      // L03: An older driver is still winding down after pause/resume or update.
      // Abort it and hand off to the new driver in its `finally` block so the
      // active goal is never left without a driver.
      if (!existing.controller.signal.aborted) existing.controller.abort("goal_driver_superseded")
      existing.pendingRestart = { args, deps }
    }
    return
  }
  const controller = new AbortController()
  const signal = deps.signal ? AbortSignal.any([deps.signal, controller.signal]) : controller.signal
  // L02/L03: When `deps.run` is injected (unit tests), register `controller`
  // here; in production `runGoalLoopHeadless` owns the single GoalRuntime slot
  // and notifies us via `onExternalAbort`.
  const unregisterAbort = deps.run
    ? (getGoalRuntime().registerAbortController?.(args.goalId, controller) ?? (() => undefined))
    : () => undefined
  const stopFor = (reason: ReplyStopReason) => {
    if (controller.signal.aborted) return
    controller.abort(reason)
    const { adapterId, conversationKey } = activeDriver.route
    void Promise.all([
      getGoalRuntime().pauseGoal(args.goalId),
      appendAudit({
        adapterId,
        kind: "inbound.policy_blocked",
        at: Date.now(),
        conversationKey,
        reason,
        message: "The goal was paused",
        fields: { goalId: args.goalId },
      }),
    ]).catch((err) =>
      log?.warn?.("Connector goal could not be paused", {
        goalId: args.goalId,
        error: err instanceof Error ? err.message : String(err),
      })
    )
  }
  const watchRoute = ({ adapterId, conversationKey }: ConnectorGoalDriverRoute) =>
    watchReplyStop(adapterId, conversationKey, stopFor)
  let unwatchRoute = () => {}
  const activeDriver: ActiveConnectorGoalDriver = {
    sessionId: args.sessionId,
    moveTo(next) {
      activeDriver.route = { ...next }
      unwatchRoute()
      unwatchRoute = watchRoute(next)
    },
    route: {
      adapterId: args.adapterId,
      conversationKey: args.conversationKey,
      conversationRef: args.conversationRef,
      ...(args.initiatorUserId ? { initiatorUserId: args.initiatorUserId } : {}),
      ...(args.deliveryTarget ? { deliveryTarget: args.deliveryTarget } : {}),
    },
    controller,
    ...(deps.signal ? { externalSignal: deps.signal } : {}),
    ...(args.goalGenerationId !== undefined ? { goalGenerationId: args.goalGenerationId } : {}),
  }
  runningDrivers.set(args.goalId, activeDriver)
  unwatchRoute = watchRoute(activeDriver.route)

  const enqueue = deps.enqueue ?? enqueueOutbound
  const makeResponder = deps.makeResponder ?? makeImPermissionResponder
  const readOverride = deps.readOverride ?? readForResolution

  // Built per request so the conversation's approval mode and active route are
  // read fresh: `/mode yolo|prompt` or cross-channel `/resume` mid-goal applies
  // immediately to the next tool approval and progress update.
  const onPermissionRequest: GoalPermissionResponder = async (request, unattended) => {
    const route = activeDriver.route
    const override = await readOverride(route.conversationKey).catch(() => undefined)
    return makeResponder({
      sessionId: args.sessionId,
      adapterId: route.adapterId,
      conversationKey: route.conversationKey,
      conversationRef: route.conversationRef,
      ...(route.deliveryTarget ? { deliveryTarget: route.deliveryTarget } : {}),
      ...(route.initiatorUserId ? { initiatorUserId: route.initiatorUserId } : {}),
      approvalMode: override?.approvalMode,
      signal,
      onUnanswered: unattended,
    })(request)
  }

  const post = async (text: string, isAnswer = false): Promise<unknown> => {
    const route = activeDriver.route
    if (!hasNoLeakingPii(text)) {
      await appendAudit({
        adapterId: route.adapterId,
        kind: "adapter.error",
        at: Date.now(),
        conversationKey: route.conversationKey,
        reason: "pii_blocked",
        message: "connector goal output rejected by PII gate before enqueue",
      })
      throw new Error("Connector goal output blocked by PII gate")
    }
    return enqueue({
      personalContext: personalSinkHost.sessionPersonalSinkContext(args.sessionId),
      adapterId: route.adapterId,
      conversationKey: route.conversationKey,
      request: {
        conversationRef: route.conversationRef,
        ...(route.deliveryTarget ? { deliveryTarget: route.deliveryTarget } : {}),
        segments: [{ type: "text", text }],
        metadata: { idempotencyKey: newIdempotencyKey() },
      },
      source: "ai-run",
      ...(isAnswer
        ? {
            aiReply: {
              adapterId: route.adapterId,
              conversationKey: route.conversationKey,
              sessionId: args.sessionId,
            },
          }
        : {}),
      authorization: { kind: "origin-reply", inboundConversationKey: route.conversationKey },
    })
  }

  void (async () => {
    try {
      // The runner initializes model and workflow execution. Load it only
      // when a goal is actually driven, not while the connector bus starts.
      const run =
        deps.run ??
        (await import("@/lib/scheduler/executors/goal-headless-runner")).runGoalLoopHeadless
      const result = await run({
        sessionId: args.sessionId,
        goalId: args.goalId,
        appSettings: args.appSettings,
        signal,
        onExternalAbort: () => {
          if (!controller.signal.aborted) controller.abort("goal_runtime_aborted")
        },
        // Room for a human approval (registry TTL 10 min) inside one turn.
        perTurnTimeoutMs: CONNECTOR_TURN_TIMEOUT_MS,
        onPermissionRequest,
        sendTurn: (sessionId, prompt, options, captureOptions) =>
          safeSendPrompt(sessionId, prompt, options, {
            ...captureOptions,
            adapterId: activeDriver.route.adapterId,
            conversationKey: activeDriver.route.conversationKey,
          }),
        onTurn: async (text) => {
          if (text.trim()) await post(text, true)
        },
        pacing: { enabled: true },
        // Connector turns resolve with no workspace (`runtime.ts` passes no
        // `activeProject`); an IM goal's turns match the rest of its conversation.
        workspace: "none",
      })
      if (!result.stale && !signal.aborted && isTerminalGoalStatus(result.status)) {
        await post(terminalGoalLine(result.status, result.turns)).catch(() => undefined)
      } else if (!result.stale && !signal.aborted && result.exit === "needs_approval") {
        // An approval card went unanswered (or could not be shown), so the
        // tool was denied and the goal paused. Say so: the pause is otherwise
        // silent here. `/goal resume` asks again.
        const tools = [...new Set((result.needsApproval ?? []).map((d) => d.toolName))].join(", ")
        await post(
          `⏸️ 目标已暂停:工具需要授权 (${tools}),发送 /goal resume 重新请求 / ` +
            `Goal paused — tools need approval: ${tools}. Send /goal resume to ask again.`
        ).catch(() => undefined)
      }
    } catch (err) {
      log?.warn?.("Connector goal driver failed", {
        goalId: args.goalId,
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      unwatchRoute()
      unregisterAbort()
      if (runningDrivers.get(args.goalId) === activeDriver) {
        runningDrivers.delete(args.goalId)
      }
      const pending = activeDriver.pendingRestart
      if (pending) {
        startConnectorGoalDriver(pending.args, pending.deps)
      }
    }
  })()
}

/**
 * Both halves of the bilingual terminal line name the outcome in their own
 * language. The status code itself (`budget_limited`, `timed_out`) is not a
 * word in either one, and an IM reply has no locale to translate against, so
 * the line follows the other connector replies: Chinese, then English.
 */
const TERMINAL_GOAL_LABELS: Record<Exclude<GoalStatus, "active" | "paused">, [string, string]> = {
  completed: ["已完成", "completed"],
  stopped: ["已停止", "stopped"],
  budget_limited: ["因预算耗尽而结束", "ended: budget used up"],
  turn_limited: ["因回合数达到上限而结束", "ended: turn limit reached"],
  timed_out: ["因超时而结束", "ended: timed out"],
  preempted: ["已被新目标取代", "superseded by a newer goal"],
}

/** The line posted when a connector-driven goal reaches a terminal status. */
export function terminalGoalLine(status: GoalStatus, turns: number): string {
  if (status === "active" || status === "paused") {
    throw new Error(`terminalGoalLine called with a non-terminal status: ${status}`)
  }
  const [zh, en] = TERMINAL_GOAL_LABELS[status]
  return `🎯 目标${zh}，共 ${turns} 回合 / Goal ${en} after ${turns} ${turns === 1 ? "turn" : "turns"}.`
}

/** True when a driver is currently running for `goalId` — tests only. */
export function __isConnectorGoalDriverRunningForTesting(goalId: string): boolean {
  return runningDrivers.has(goalId)
}

/** Clears the running-driver registry — tests only. */
export function __resetConnectorGoalDriversForTesting(): void {
  runningDrivers.clear()
}

/**
 * Build a slash context for headless `/goal` dispatch. The goal action reads
 * only `args` / `activeSessionId` / `chatStatus`; the interactive-composer
 * callbacks (`startNewSession`, `openSettings`, `setPermissionMode`,
 * `pushSystemMessage`) are inert no-ops here — there is no composer to drive.
 */
function makeInertSlashContext(args: string, sessionId: string): SlashContext {
  const noop = () => {}
  return {
    args,
    activeSessionId: sessionId,
    chatStatus: "idle",
    currentPermissionMode: null,
    startNewSession: noop,
    openSettings: noop,
    setPermissionMode: noop,
    pushSystemMessage: noop,
  }
}

export const __testing__ = { makeInertSlashContext }
