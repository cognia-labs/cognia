/**
 * Headless `/goal` loop driver for the scheduler.
 *
 * The interactive goal loop is pumped by the chat hook
 * (`hooks/chat/use-agent-chat.ts`): after each turn it builds a judge client,
 * calls `handleTurnComplete`, and dispatches the returned continuation as the
 * next user message. A scheduled goal has no chat hook, so this module
 * reproduces that loop using the same primitives:
 *
 *   1. Resolve SendOptions for the session WITH `activeGoal` so build-options
 *      injects the goal system section, and with the session's owning
 *      workspace as `activeProject` so the turn gets that workspace's
 *      instructions, roots, knowledge and confinement, gated by Workspace
 *      Trust exactly as a scheduled chat turn is.
 *   2. Run one turn headlessly via `runAndCaptureAssistantReply` (captures the
 *      assistant text + per-turn usage).
 *   3. Feed the result to `handleTurnComplete` (the pure turn-driver), which
 *      persists the delta, evaluates exit conditions, runs the judge, and
 *      returns continue / exit / aborted / stale.
 *   4. On `continue`, send the returned continuation message as the next turn.
 *
 * Bounding: `handleTurnComplete` enforces the goal's own exit conditions
 * (turns / budget / timeout / judge), so the loop terminates on its own. A
 * defensive hard cap guards against a wedged generation that never reaches a
 * terminal status.
 *
 * The first user message is the goal's `safeObjective` — the redacted text, so
 * no raw PII leaves the device in the headless (un-reviewed) path. Subsequent
 * turns use the turn-driver's generated continuation messages.
 *
 * By default nobody is watching these turns (the scheduler). A tool's
 * permission request is answered at once by the unattended responder: denied,
 * with the model told why. The turn driver then pauses the goal with exit
 * `needs_approval` rather than continue into the same wall, and the result
 * names the denied tools. A caller with a human in the loop supplies its own
 * responder (`onPermissionRequest`; the IM driver asks in the conversation).
 * Its answers are decisions, so only the requests it hands back to the
 * unattended responder, the ones nobody could answer, pause the goal.
 */

import type {
  AppSettings,
  PermissionRequestEvent,
  SendContent,
  SendOptions,
  UnattendedPermissionProfileV1,
} from "@cognia/agent-config-types"
import {
  isTerminalGoalStatus,
  type ExitReason,
  type Goal,
  type GoalStatus,
} from "@cognia/plugin-contract/types/goal"
import { getGoal } from "@/lib/db/goals"
import { getSession } from "@/lib/db/sessions"
import { recordGoalUsage, swallowUsageWrite } from "@/lib/db/session-usage"
import { claimTurnUsage, trackCaptureUsage } from "@/lib/usage/claimed-turn-usage"
import { resolveSendOptions } from "@/lib/claude/build-options"
import { runAndCaptureAssistantReply } from "@/lib/ai/agent/execution/run-and-capture"
import {
  RunAndCaptureError,
  type CapturePermissionDecision,
  type RunAndCaptureOptions,
  type RunAndCaptureResult,
} from "@/lib/ai/agent/execution/capture-types"
import { buildGoalJudgeClient } from "@/lib/goal/judge-client"
import { handleTurnComplete } from "@/lib/goal/turn-driver"
import { getGoalRuntime } from "@/lib/goal/runtime"
import { gateContinuation } from "@/lib/goal/pacing"
import { turnCostAuthority } from "@/lib/usage/turn-cost-authority"
import {
  createUnattendedPermissionResponder,
  needsApprovalSummary,
  type UnattendedPermissionDenial,
  type UnattendedPermissionResponder,
} from "@/lib/ai/agent/execution/permissions/unattended-responder"
import { createUnattendedPark } from "@/lib/ai/agent/execution/permissions/unattended-park"
import { holdExecutionClock } from "../execution-clock"
import type { AgentSend } from "./agent-send"
import {
  loadOwningWorkspace,
  missingOwningWorkspaceError,
  resolveScheduledWorkspaceTrust,
} from "./owning-workspace"
import { loggers } from "@cognia/logging"

const log = loggers.scheduler

/**
 * A caller's answer to a goal turn's tool permission request. `unattended` is
 * the run's default responder: hand it a request nobody could decide and it
 * denies it the unattended way and records it for `needsApproval`.
 */
export type GoalPermissionResponder = (
  request: PermissionRequestEvent,
  unattended: UnattendedPermissionResponder["onPermissionRequest"]
) => CapturePermissionDecision | Promise<CapturePermissionDecision>

export interface RunGoalLoopInput {
  sessionId: string
  goalId: string
  appSettings: AppSettings | null
  signal: AbortSignal
  /** Called when GoalRuntime aborts this run externally (pause/stop/update) so outer drivers can mark themselves exiting (L02/L03). */
  onExternalAbort?: () => void
  /** Per-turn capture timeout (ms). Defaults to the run-and-capture default. */
  perTurnTimeoutMs?: number
  /**
   * Called after each completed turn with the captured assistant text. The
   * scheduler leaves it unset (no per-turn delivery); the connector driver
   * uses it to post every turn back to the IM conversation.
   */
  onTurn?: (text: string, turnIndex: number, goal: Goal) => void | Promise<void>
  /**
   * Model-send seam for unreviewed runtimes. Connector callers inject their
   * PII-gated sender; the scheduler keeps the existing capture implementation.
   */
  sendTurn?: (
    sessionId: string,
    prompt: SendContent,
    options: SendOptions | undefined,
    captureOptions: RunAndCaptureOptions
  ) => Promise<RunAndCaptureResult>
  /**
   * The scheduled run's send marker (ADR-0288): saved before the first prompt
   * leaves, and used to repeat a turn's closing step on its own. The connector
   * driver has no scheduled run and leaves it unset.
   */
  send?: Pick<AgentSend, "begin" | "finish">
  /**
   * Opt-in continuation pacing. OFF by default so the scheduler path is
   * byte-for-byte unchanged (a cron firing IS the scheduled goal's pacing).
   * The connector driver turns it on so IM goals honor manualContinue /
   * quiet-hours / min-interval between turns, deferring or holding as the
   * pacing gate decides.
   */
  pacing?: {
    enabled: boolean
    /** Clock source (defaults to `Date.now`). */
    now?: () => number
    /** Sleep primitive (defaults to `setTimeout`). */
    sleep?: (ms: number) => Promise<void>
    /** Max single sleep before re-checking status + re-evaluating the gate. */
    maxSleepMs?: number
  }
  /**
   * Which workspace each turn resolves against. `"owning"` (the default) is
   * the session's own workspace (ADR-0144), never the one open in the UI: its
   * custom instructions, CLAUDE.md/AGENTS.md from every root, project
   * knowledge, additional directories and workspace confinement, the same as
   * a scheduled chat turn. `"none"` resolves with no workspace, as connector
   * turns do (see `activeProject` in `lib/claude/build-options.ts`); the
   * connector driver passes it so an IM goal matches the rest of its
   * conversation.
   */
  workspace?: "owning" | "none"
  /**
   * Who answers each turn's tool permission requests. Unset (the scheduler),
   * the unattended responder denies every request at once, and a turn with a
   * denial pauses the goal `needs_approval`. A caller with a human in the loop
   * supplies its own: the connector driver projects an IM approval card. What
   * it returns is a decision, so a human's Deny reaches the model like any
   * other tool result and the goal carries on.
   *
   * A request no human could decide (the card was never shown, or expired
   * untapped) goes to the `unattended` argument instead. Those denials, and
   * only those, feed `needsApproval` and the `needs_approval` pause, since
   * the next turn would find nobody there either.
   */
  onPermissionRequest?: GoalPermissionResponder
  /**
   * The run is unattended (ADR-0224), which the scheduler says and the
   * connector driver does not. Every turn then carries the permission
   * profile, and with no {@link onPermissionRequest} a request parks for a
   * person under {@link label} instead of being denied at once; the turn's
   * timeout and the scheduled execution's clock stop while it waits. The
   * connector driver leaves it unset: its IM card already waited for a person.
   */
  unattended?: {
    label: string
    permissionProfile?: UnattendedPermissionProfileV1
  }
}

export interface RunGoalLoopResult {
  status: GoalStatus
  turns: number
  lastResponse?: string
  error?: string
  awaitingAcceptance?: boolean
  /** The last turn finished, and keeping what it changed failed. */
  notSaved?: boolean
  /** True when the driver exited because the goal's generation moved on (paused/stopped/updated externally). */
  stale?: boolean
  /** The goal's exit, when the loop ended on one (not on a stop, abort or error). */
  exit?: ExitReason
  /**
   * Every tool request the run denied for want of an approver, in arrival
   * order: with the default responder every request that asked, with a
   * caller's `onPermissionRequest` only those it handed to `unattended`. A
   * human's Deny is never listed. Present only when there was one. The goal is
   * then `paused` with exit `needs_approval`, unless the turn ended it another
   * way (the judge found it done, a limit fired).
   */
  needsApproval?: UnattendedPermissionDenial[]
}

export async function runGoalLoopHeadless(input: RunGoalLoopInput): Promise<RunGoalLoopResult> {
  // Answer each permission request now, rather than leave it to whichever
  // listener the shell has: the desktop's silent "session not open" deny, or
  // the headless Node backend's hang until the capture timeout. With no caller
  // responder nobody is watching, so every request gets a recorded denial.
  // With one, only the requests it hands back are recorded.
  const callerResponder = input.onPermissionRequest
  const permissions = createUnattendedPermissionResponder("goal", {
    ...(input.unattended && !callerResponder
      ? {
          park: createUnattendedPark({
            origin: "scheduler",
            sessionId: input.sessionId,
            label: input.unattended.label,
            ...(input.signal ? { signal: input.signal } : {}),
          }),
        }
      : {}),
  })
  const answer: RunAndCaptureOptions["onPermissionRequest"] = callerResponder
    ? (request) => callerResponder(request, permissions.onPermissionRequest)
    : permissions.onPermissionRequest
  // A parked request is a person's think-time: the scheduled execution's
  // clock stops while it waits, like the turn's own.
  const onPermissionRequest: RunAndCaptureOptions["onPermissionRequest"] = permissions.parks
    ? async (request) => {
        const release = holdExecutionClock(input.signal)
        try {
          return await answer!(request)
        } finally {
          release()
        }
      }
    : answer
  let result: RunGoalLoopResult
  try {
    result = await driveGoalLoop(input, permissions, onPermissionRequest)
  } catch (error) {
    await permissions.finish("failed", error instanceof Error ? error.message : String(error))
    throw error
  }
  await permissions.finish(
    result.status === "completed"
      ? "completed"
      : result.error === "aborted"
        ? "cancelled"
        : "failed",
    result.error
  )
  return permissions.needsApproval()
    ? { ...result, needsApproval: [...permissions.denials] }
    : result
}

async function driveGoalLoop(
  input: RunGoalLoopInput,
  permissions: UnattendedPermissionResponder,
  onPermissionRequest: RunAndCaptureOptions["onPermissionRequest"]
): Promise<RunGoalLoopResult> {
  const { sessionId, goalId, appSettings, signal } = input
  const sendTurn = input.sendTurn ?? runAndCaptureAssistantReply

  const session = await getSession(sessionId)
  if (!session) {
    return { status: "stopped", turns: 0, error: `Session not found: ${sessionId}` }
  }

  const initial = await getGoal(goalId)
  if (!initial) return { status: "stopped", turns: 0, error: `Goal not found: ${goalId}` }

  const judgeClient = buildGoalJudgeClient(session, appSettings, {
    model: initial.config.judgeModel,
    provider: initial.config.judgeProvider,
  })
  if (!judgeClient) {
    return {
      status: initial.status,
      turns: 0,
      error: "Goal judge client unavailable (legacy env-key setup cannot judge headlessly)",
    }
  }

  // L02: Register a per-run AbortController with GoalRuntime so external
  // `/goal stop`, `/goal pause`, or objective updates abort the active headless
  // turn immediately rather than letting a late turn finish and deliver.
  const runtimeAbort = new AbortController()
  if (input.onExternalAbort) {
    runtimeAbort.signal.addEventListener("abort", () => input.onExternalAbort?.(), { once: true })
  }
  const unregisterAbort =
    getGoalRuntime().registerAbortController?.(goalId, runtimeAbort) ?? (() => undefined)
  const loopSignal = AbortSignal.any([signal, runtimeAbort.signal])

  // First turn sends the redacted objective; later turns send the turn-driver's
  // continuation message.
  let nextPrompt: string | null = null
  let turns = 0
  let lastResponse: string | undefined

  // Pacing state (only consulted when `pacing.enabled`).
  const nowFn = input.pacing?.now ?? Date.now
  const sleepFn =
    input.pacing?.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        if (loopSignal.aborted) {
          resolve()
          return
        }
        const onAbort = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          loopSignal.removeEventListener("abort", onAbort)
          resolve()
        }, ms)
        loopSignal.addEventListener("abort", onAbort, { once: true })
      }))
  const maxSleepMs = input.pacing?.maxSleepMs ?? 60_000
  let lastContinuationAt: number | undefined

  try {
    // Defensive hard cap: maxTurns (the real bound is inside handleTurnComplete)
    // plus a small buffer for parse-error continues.
    // Headless runs cannot depend on the UI's asynchronous projection subscriber.
    const { syncGoalExecutionRun } = await import("@/lib/execution/agent-state-bridge")
    await syncGoalExecutionRun(initial, session)
    const hardCap = (initial.config.maxTurns ?? 20) + 5

    // The session's own workspace: a scheduled goal's session carries its task's
    // `projectId` (`scheduledSessionAttribution`), a bound session its binding's.
    // Same precedence as `resolveSessionWorkspace`. Resolved once, like the
    // session itself. Nothing below rewrites the cwd or additional directories
    // `resolveSendOptions` returns, so the confinement roots it derives from
    // them already name the directories the turn works in.
    const owningProjectId = session.projectId || session.executionContext?.projectId
    const owning =
      input.workspace === "none"
        ? { project: null, readFailed: false }
        : await loadOwningWorkspace(owningProjectId, { goalId, sessionId })
    // A goal whose workspace was deleted does not run on with none, which
    // would drop its roots, skills and trust gate.
    if ("missing" in owning && owning.missing && owningProjectId) {
      return { status: "stopped", turns: 0, error: missingOwningWorkspaceError(owningProjectId) }
    }
    const activeProject = owning.project
    // The gate a scheduled chat run applies, over the same workspace: an
    // untrusted checkout runs every goal turn in Restricted Mode.
    const workspaceTrust = await resolveScheduledWorkspaceTrust(owning, {
      goalId,
      sessionId,
    })

    while (turns < hardCap) {
      if (loopSignal.aborted) {
        return { status: "paused", turns, lastResponse, error: "aborted", stale: true }
      }

      const goal = await getGoal(goalId)
      if (!goal) return { status: "stopped", turns, lastResponse, error: "goal removed mid-run" }
      if (isTerminalGoalStatus(goal.status)) {
        return { status: goal.status, turns, lastResponse }
      }
      if (goal.status !== "active") {
        // Paused externally — stop driving; the run is no longer ours.
        return { status: goal.status, turns, lastResponse }
      }

      // Pacing gate — consulted only between turns (never before the first, when
      // `nextPrompt` is still null) and only when the caller opted in.
      if (input.pacing?.enabled && nextPrompt !== null) {
        const decision = gateContinuation(goal, nowFn(), lastContinuationAt)
        if (decision.kind === "hold") {
          // manualContinue: there is no headless way to advance one turn, so the
          // goal stays active + idle and the driver exits.
          return { status: goal.status, turns, lastResponse, error: "held" }
        }
        if (decision.kind === "defer") {
          const waitMs = Math.min(Math.max(0, decision.untilMs - nowFn()), maxSleepMs)
          if (waitMs > 0) {
            await sleepFn(waitMs)
            continue // re-check status + re-evaluate the gate (bounds long defers)
          }
        }
      }

      const prompt = nextPrompt ?? goal.safeObjective
      const capturedGenerationId = goal.generationId
      // A deadline that passed while the loop waited sends no further turn.
      if (await getGoalRuntime().expireGoal(goalId, capturedGenerationId)) {
        return { status: "timed_out", turns, lastResponse, exit: "timed_out" }
      }

      const { startToolExecutionRun, finishToolExecutionRun } =
        await import("@/lib/execution/acting-authority")
      let turnRun: Awaited<ReturnType<typeof startToolExecutionRun>> | undefined
      let resolved
      try {
        turnRun = await startToolExecutionRun(sessionId, {
          parentRunId: `execution:goal:${goalId}`,
          title: "Goal turn",
        })
        resolved = await resolveSendOptions({
          executionIdentity: { runId: turnRun.id, sessionId },
          session,
          appSettings,
          activeGoal: goal,
          activeProject,
          workspaceRestricted: workspaceTrust.restricted,
          trustedWorkspaceRoots: workspaceTrust.trustedRoots,
          ...(input.unattended
            ? {
                capabilityGrants: [
                  {
                    schemaVersion: 1 as const,
                    source: { kind: "goal" as const, id: goalId },
                    permissionProfile: { ...(input.unattended.permissionProfile ?? {}) },
                  },
                ],
              }
            : {}),
        })
      } catch (err) {
        if (turnRun) await finishToolExecutionRun(turnRun.id, true)
        return {
          status: goal.status,
          turns,
          lastResponse,
          error: err instanceof Error ? err.message : String(err),
        }
      }

      const deniedBefore = permissions.denials.length
      let captureText = ""
      let tokensDelta = 0
      let budgetExceeded = false
      let captureUsage: Awaited<ReturnType<typeof runAndCaptureAssistantReply>>["usage"]
      // The goal's deadline ends this turn as well, instead of only being read
      // when the turn settles: a single long turn cannot outrun it.
      const turnAbort = new AbortController()
      let pastDeadline = false
      const releaseDeadline = getGoalRuntime().guardTurnDeadline(goal, () => {
        pastDeadline = true
        turnAbort.abort("goal_deadline")
      })
      // The runner books each turn its own sender runs, under the goal, naming
      // who served it so it reaches the provider and workspace budgets. The
      // desktop chat runtime books every `result` it sees as a `chat` row naming
      // no provider, so the turn is claimed and counts once. An injected
      // sender (the connector's `safeSendPrompt`) books its own row instead.
      const runnerBooks = input.sendTurn === undefined
      const usageTracker = trackCaptureUsage()
      if (runnerBooks) {
        resolved.turnId ??= crypto.randomUUID()
        claimTurnUsage(sessionId, resolved.turnId)
      }
      const bookTurn = () => {
        const usage = usageTracker.resolve(captureUsage)
        if (!runnerBooks || !usage || !turnRun) return
        const projectId = session.projectId ?? activeProject?.id
        swallowUsageWrite(
          recordGoalUsage({
            goalId,
            // Keyed by the turn's run: a failed or stale turn was billed too,
            // and has no turn number.
            turnId: turnRun.id,
            usage,
            ...(resolved.provider ? { providerId: resolved.provider } : {}),
            ...(resolved.model ? { model: resolved.model } : {}),
            ...(projectId ? { projectId } : {}),
            runId: turnRun.id,
            costAuthority: turnCostAuthority(resolved),
          })
        )
      }
      // F05 + R2-P1 #4: open the workspace lease INSIDE `try` so any Host
      // refusal or abort still runs `catch`/`finally` (`finishToolExecutionRun`
      // and `releaseDeadline`).
      const combinedSignal = AbortSignal.any([loopSignal, turnAbort.signal])
      let workspaceTurn:
        import("@/lib/task-workspace/run-lease").SendOptionsWorkspaceTurn<typeof resolved> | null =
        null
      let settledSuccess = false
      try {
        const { openSendOptionsWorkspaceTurn } = await import("@/lib/task-workspace/run-lease")
        workspaceTurn = await openSendOptionsWorkspaceTurn(resolved, {
          sessionId,
          turnId: resolved.turnId ?? turnRun.id,
          executionRunId: turnRun.id,
          surface: "goal",
          agentId: goalId,
          agentKind: "scheduled-goal",
          signal: combinedSignal,
        })
        const effectiveResolved = workspaceTurn?.options ?? resolved
        const capture = await sendTurn(sessionId, prompt, effectiveResolved, {
          onEvent: usageTracker.observe,
          signal: combinedSignal,
          ...(input.send ? { beforeDispatch: () => input.send!.begin({ goalId, sessionId }) } : {}),
          ...(typeof input.perTurnTimeoutMs === "number"
            ? { timeoutMs: input.perTurnTimeoutMs }
            : {}),
          execution: { kind: "goal", label: `Goal ${goalId.slice(0, 8)}`, taskId: goalId },
          onPermissionRequest,
          ...(permissions.parks || input.onPermissionRequest
            ? { pauseTimeoutWhileAwaitingPermission: true }
            : {}),
          // ADR-0239: an IM-driven goal's requester answers in the conversation.
          outboundPolicy: { unattended: !input.onPermissionRequest, executionRunId: turnRun.id },
        })
        workspaceTurn?.confirmStop()
        settledSuccess = true
        captureText = capture.text
        lastResponse = capture.text
        captureUsage = capture.usage
        tokensDelta = (capture.usage?.inputTokens ?? 0) + (capture.usage?.outputTokens ?? 0)
        budgetExceeded = capture.resultSubtype === "error_max_budget_usd"
        if (workspaceTurn) {
          const { lease, executorStop } = workspaceTurn
          const settle = () => lease.settle("ready", executorStop)
          await (input.send ? input.send.finish(settle) : settle())
        }
      } catch (err) {
        if (workspaceTurn && !settledSuccess) {
          const isAbortOrTimeout =
            combinedSignal.aborted ||
            (err instanceof RunAndCaptureError && (err.code === "aborted" || err.timedOut === true))
          const isDeterministicStop =
            !isAbortOrTimeout &&
            err instanceof RunAndCaptureError &&
            !err.timedOut &&
            err.code !== "aborted" &&
            err.code !== "control_lost"
          if (isDeterministicStop) workspaceTurn.confirmStop()
          await workspaceTurn.lease
            .settle(isAbortOrTimeout ? "cancelled" : "failed", workspaceTurn.executorStop)
            .catch(() => undefined)
        }
        bookTurn()
        await finishToolExecutionRun(turnRun.id, true)
        if (pastDeadline) return { status: "timed_out", turns, lastResponse, exit: "timed_out" }
        if ((err instanceof RunAndCaptureError && err.code === "aborted") || loopSignal.aborted) {
          return { status: "paused", turns, lastResponse, error: "aborted", stale: true }
        }
        // A turn-level failure ends the run, so the schedule's notify policy
        // can say so, rather than silently looping.
        return {
          status: goal.status,
          turns,
          lastResponse,
          error: err instanceof Error ? err.message : String(err),
          ...(settledSuccess ? { notSaved: true } : {}),
        }
      } finally {
        releaseDeadline()
      }

      bookTurn()
      await finishToolExecutionRun(turnRun.id)
      turns += 1
      // The deadline passed as the turn finished: the goal already ended.
      if (pastDeadline) return { status: "timed_out", turns, lastResponse, exit: "timed_out" }
      if (loopSignal.aborted) {
        return { status: "paused", turns, lastResponse, error: "aborted", stale: true }
      }

      // L02: Verify generation fence BEFORE delivering the turn output so a
      // late turn from a stopped, paused, or superseded generation is dropped.
      const outcome = await handleTurnComplete({
        goalId,
        lastResponse: captureText,
        tokensDelta,
        budgetExceeded,
        judgeClient,
        signal: loopSignal,
        capturedGenerationId,
        needsApproval: permissions.denials.slice(deniedBefore).map((denial) => denial.toolName),
      })

      log.debug("Scheduler goal turn complete", {
        goalId,
        turns,
        outcome: outcome.kind,
      })

      switch (outcome.kind) {
        case "continue":
          if (!loopSignal.aborted) await input.onTurn?.(captureText, turns, goal)
          nextPrompt = outcome.userMessage
          // Baseline for the next pacing gate's interval math.
          lastContinuationAt = nowFn()
          break
        case "exit":
          if (!loopSignal.aborted) await input.onTurn?.(captureText, turns, goal)
          return {
            status: outcome.resultingStatus,
            turns,
            lastResponse,
            exit: outcome.exit,
            ...(outcome.resultingStatus === "paused" && (await getGoal(goalId))?.awaitingAcceptance
              ? { awaitingAcceptance: true }
              : {}),
            ...(outcome.exit === "needs_approval"
              ? { error: needsApprovalSummary(permissions) }
              : {}),
          }
        case "aborted":
          return { status: "paused", turns, lastResponse, error: "aborted", stale: true }
        case "stale": {
          const fresh = await getGoal(goalId)
          return {
            status: fresh?.status ?? goal.status,
            turns,
            lastResponse,
            error: outcome.reason,
            stale: true,
          }
        }
        case "no_goal":
          return {
            status: "stopped",
            turns,
            lastResponse,
            error: "goal removed mid-run",
            stale: true,
          }
      }
    }

    // Hard-cap fallthrough — should be unreachable given the in-driver bounds.
    const final = await getGoal(goalId)
    return {
      status: final?.status ?? "stopped",
      turns,
      lastResponse,
      error: "goal loop hit defensive hard cap",
    }
  } finally {
    unregisterAbort()
  }
}
