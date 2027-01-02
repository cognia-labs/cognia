"use client"

import { getGoalRuntime } from "@/lib/goal/runtime"
import { handleTurnComplete } from "@/lib/goal/turn-driver"
import { parseSuggestedDelay } from "@/lib/goal/prompts"
import { defaultLifecycleFirer } from "@/lib/ai/agent/execution/hooks/lifecycle-firer"
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { runTitleTask, shouldGenerateTitle } from "@/lib/ai/generation/run-title-task"
import { markTitleFailed, clearTitleRetry } from "@/lib/ai/generation/title-retry"
import { smartContentPreview } from "@/lib/ai/generation/smart-preview"
import { generateTurnLabel } from "@/lib/ai/generation/turn-label"
import { gateContinuation } from "@/lib/goal/pacing"
import { getLoopRuntime } from "@/lib/loop/runtime"
import { gateLoopContinuation } from "@/lib/loop/pacing"
import type { LoopStatus } from "@/types/loop"
import type { Goal, GoalStatus } from "@cognia/plugin-contract/types/goal"
import type { PlanStatus } from "@cognia/plugin-contract/types/agent/plan"
import {
  persistMessages,
  updateMessageMetadata,
  type MessagePersistOptions,
} from "@/lib/db/messages"
import { randomIdPart } from "@/lib/db/row-id"
import { getSession } from "@/lib/db/sessions"
import {
  autoSessionTitlesWrittenHere,
  sessionTitleStillAuto,
  writeAutoSessionTitle,
} from "@/lib/chat/session-title-writes"
import type { MessageReplyTo, SendContent, SendOptions } from "@cognia/agent-config-types"
import { useChatStore, type LastSendCacheEntry } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import type { UIMessage } from "ai"
import { stripPromptPreambleFromContent } from "@/lib/chat/prompt-preamble"
import { extractAssistantText, extractPlainText } from "@/lib/chat/message-text"
import { prepareOwnerHistory } from "@/lib/execution/personal-visibility"
import { isChatTurnQueued } from "@/lib/execution/chat-lease"
import { sessionStatusOf } from "@/lib/chat/steer-runtime"
import { stopChatTurn } from "./chat-control-bridge"
import { loggers } from "@cognia/logging"

const chatLog = loggers.chat

// Moved to a dependency-light module so a Host's brain can read a transcript
// without loading the chat view; re-exported for the callers that import here.
export { extractAssistantText, extractPlainText }

/**
 * Error surfaced on every in-flight session when the sidecar process dies.
 *
 * The sidecar does NOT emit a per-session `session_ended` on crash (only a
 * single global `sidecar_exited`), so without this the foreground session
 * freezes in `streaming` forever.
 *
 * This string is now ONLY a telemetry/log artifact for the agent-trace span.
 * It used to be written into the session error as a sentinel and then
 * string-compared back in `chat-view.tsx` to pick a localized message — a
 * round-trip that existed purely because the store had no way to carry a code.
 * The UI now reads the `sidecarExited` diagnostic directly, so this is
 * deliberately module-private: re-exporting it invites the sentinel back.
 */
export const SIDECAR_EXITED_TRACE_MESSAGE =
  "The assistant process stopped unexpectedly. Your last turn was interrupted — retry to continue."

/**
 * Write the instant first-message title preview onto a session — but only when
 * the session still carries a placeholder title (never clobber a user rename),
 * re-reading a *fresh* row so a concurrent write can't be overwritten from a
 * stale snapshot. Shared by both the external-agent and SDK send paths.
 */
export async function applyInstantTitle(sessionId: string, content: SendContent): Promise<void> {
  // The typed text, not the context envelope: every chat started from a
  // reference would otherwise be titled after the envelope's opening tag.
  const preview = smartContentPreview(stripPromptPreambleFromContent(content), 40)
  if (!preview) return
  await writeAutoSessionTitle(sessionId, preview, { overPlaceholderOnly: true })
}

/**
 * Background "utility model" work fired once a turn seals: upgrade the
 * machine-set conversation title to an LLM-generated one on the first
 * assistant turn, and (opt-in) generate a short timeline-minimap label for
 * the latest user turn. Fire-and-forget — never blocks the per-session event
 * queue, and every failure is swallowed (the placeholder title / raw label
 * remain). `messages` is the just-sealed turn snapshot.
 */
export function runUtilityModelTasks(sessionId: string, messages: UIMessage[]): void {
  void (async () => {
    try {
      const settings = useSettingsStore.getState().settings
      if (!settings) return
      const locale = settings.language
      const sessionRow = await getSession(sessionId).catch(() => undefined)
      if (!sessionRow) return
      const history = await prepareOwnerHistory(
        messages.map((message) => ({ ...message, sessionId })),
        { session: sessionRow }
      )
      if (history.withheldMessageIds.length) return

      // ── Conversation title: first assistant turn, enabled, not renamed ──
      const titleCfg = settings.conversationTitle
      const assistantCount = messages.filter((m) => m.role === "assistant").length
      if (
        shouldGenerateTitle({
          titleEnabled: titleCfg?.enabled,
          assistantCount,
          titleAuto: sessionRow.titleAuto,
        }) &&
        (await autoSessionTitlesWrittenHere(sessionId))
      ) {
        const firstUser = messages.find((m) => m.role === "user")
        const firstAssistant = messages.find((m) => m.role === "assistant")
        const sourceText = extractPlainText(firstUser)
        const resultText = extractAssistantText(firstAssistant)
        const titleResult = await runTitleTask({
          session: sessionRow,
          appSettings: settings,
          override: titleCfg,
          featureId: "conversation-title",
          sourceText,
          resultText,
          locale,
          currentTitle: sessionRow.title,
          dedupKey: sessionId,
          // Re-read titleAuto before writing — the user may have renamed the
          // session while the model call was in flight.
          isStillAuto: () => sessionTitleStillAuto(sessionId),
          persist: async (title) => {
            await writeAutoSessionTitle(sessionId, title)
          },
        })
        if (titleResult) {
          clearTitleRetry(sessionId)
        } else {
          // Title generation failed — mark for retry on next session focus / app resume.
          markTitleFailed(sessionId, { sourceText, resultText, locale })
        }
      }

      // ── Timeline minimap label for the latest user turn (opt-in) ──
      const labelCfg = settings.conversationTimeline?.labelSummary
      if (labelCfg?.enabled) {
        const store = useChatStore.getState()
        const raw = store.activeSessionId === sessionId ? store.messages : messages
        const current = await prepareOwnerHistory(
          raw.map((message) => ({ ...message, sessionId })),
          { session: sessionRow }
        )
        const msgs = current.messages
        let lastUserIdx = -1
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i].role === "user") {
            lastUserIdx = i
            break
          }
        }
        if (lastUserIdx >= 0) {
          const userMsg = msgs[lastUserIdx]
          const userMsgId = userMsg.id
          const meta = (userMsg as { metadata?: Record<string, unknown> }).metadata ?? {}
          if (userMsgId && !meta.minimapLabel && !current.withheldMessageIds.includes(userMsgId)) {
            const { buildUtilityLlmClient } = await import("@/lib/ai/generation/utility-client")
            const client = buildUtilityLlmClient({
              session: sessionRow,
              appSettings: settings,
              override: labelCfg,
              featureId: "timeline-label",
            })
            if (client) {
              const label = await generateTurnLabel(client, {
                userText: extractPlainText(userMsg),
                locale,
                promptContext: {
                  sessionId,
                  workspaceId: sessionRow.projectId,
                  agentId: sessionRow.characterId,
                },
              })
              if (label) {
                // Patch the in-memory store by *id* against its current state —
                // never replace it with the pre-await snapshot, which may have
                // gone stale if the user sent another turn during the model call.
                if (useChatStore.getState().activeSessionId === sessionId) {
                  const current = useChatStore.getState().messages
                  const idx = current.findIndex((m) => m.id === userMsgId)
                  if (idx >= 0) {
                    const curMeta =
                      (current[idx] as { metadata?: Record<string, unknown> }).metadata ?? {}
                    const next = current.slice()
                    next[idx] = {
                      ...current[idx],
                      metadata: { ...curMeta, minimapLabel: label },
                    } as UIMessage
                    useChatStore.getState().replaceMessages(next)
                  }
                }
                // Targeted single-row DB write — cannot delete a newer turn that
                // landed while the model call was in flight (see the persist-race
                // guard in lib/db/messages.ts).
                await updateMessageMetadata(sessionId, userMsgId, {
                  minimapLabel: label,
                }).catch(() => {})
              }
            }
          }
        }
      }
    } catch (err) {
      chatLog.warn("utility-model tasks failed", { error: err })
    }
  })()
}

/** Signature of the hook's `send`, threaded into `handleEvent` via a ref. */
export type SendFn = (
  content: SendContent,
  opts?: SendOptions,
  callOptions?: {
    sharedRequest?: { messageId: string; queueItemId: string; takeover?: boolean }
    skipUserAppend?: boolean
    throwOnError?: boolean
    backgroundDelivery?: { id: string; onAccepted: () => void; personalRunIds?: readonly string[] }
    bypassDelegation?: boolean
    goalTurn?: { id: string; generationId: string }
    sessionId?: string
    steerDrain?: boolean
    webSearchContext?: SendOptions["webSearchContext"]
    /** Drained steer entries keep the turn metadata they were typed with. */
    replyTo?: MessageReplyTo
    promptPreamble?: import("@/lib/chat/prompt-preamble").PromptPreambleSummary
    citations?: readonly import("@/lib/chat/mentions/types").ContextRef[]
    /** The in-session plan step this turn runs (`AgentChatSendCallOptions.planStep`). */
    planStep?: import("@/lib/agent/plan/turn-driver").PlanStepTurn
  }
) => Promise<boolean | void>

/**
 * Goal ids for which we've already surfaced the "can't build a judge client"
 * notice this process. Prevents re-warning on every turn for a legacy
 * `ANTHROPIC_API_KEY`-env-only setup. Module-scope so it survives the
 * module-scope `handleEvent` callback.
 */
export const goalJudgeClientWarned = new Set<string>()

/** Epoch ms of the last dispatched auto-continuation, per goal (interval gating). */
export const goalLastContinuationAt = new Map<string, number>()

/** Active manual-continue unsubscribe fns, per goal (one held continuation at a time). */
export const goalManualUnsub = new Map<string, () => void>()

/** Active defer timers, per goal (quiet-hours / interval). */
export const goalDeferTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** Tear down any pending continuation (defer timer + manual subscription) for a goal. */
export function clearPendingContinuation(goalId: string): void {
  const timer = goalDeferTimers.get(goalId)
  if (timer) {
    clearTimeout(timer)
    goalDeferTimers.delete(goalId)
  }
  const unsub = goalManualUnsub.get(goalId)
  if (unsub) {
    unsub()
    goalManualUnsub.delete(goalId)
  }
}

export function guardGoalTurn(goal: Goal) {
  getGoalRuntime().guardTurnDeadline(goal, () => stopGoalTurn(goal.sessionId))
}

/** Returns true when the goal owns the next turn, including a manual or deferred continuation. */
export async function settleGoalTurn(input: {
  sessionId: string
  source: LastSendCacheEntry["goalTurn"]
  assistant: UIMessage | undefined
  tokensDelta: number
  budgetExceeded?: boolean
  sendRef: React.RefObject<SendFn | null>
  ownedRef?: React.RefObject<SendFn | null>
  isCurrent: () => boolean
  writeOptions?: MessagePersistOptions
}): Promise<boolean> {
  const { sessionId, source, assistant, isCurrent } = input
  if (source === null || !isCurrent()) return false
  const runtime = getGoalRuntime()
  const goal = await runtime.getActiveGoalForSession(sessionId)
  if (!goal || goal.awaitingAcceptance || !isCurrent()) return false
  if (source) {
    if (source.id !== goal.id || source.generationId !== goal.generationId) return false
  } else if (goal.awaitingInstruction) return false

  const appendCard = async (text: string) => {
    if (!isCurrent()) return
    useChatStore.getState().appendMessageToSession(sessionId, {
      id: `sys-goal-${Date.now()}-${randomIdPart()}`,
      role: "system",
      parts: [{ type: "text", text }],
    })
    const messages = useChatStore.getState().sessions[sessionId]?.messages ?? []
    await persistMessages(sessionId, messages, input.writeOptions).catch(() => {})
  }
  const session = await getSession(sessionId).catch(() => undefined)
  const { buildGoalJudgeClient } = await import("@/lib/goal/judge-client")
  if (!isCurrent()) return false
  const judgeClient = buildGoalJudgeClient(session, useSettingsStore.getState().settings, {
    model: goal.config.judgeModel,
    provider: goal.config.judgeProvider,
  })
  if (!judgeClient) {
    if (!(await runtime.pauseGoal(goal.id, goal.generationId))) return false
    if (!goalJudgeClientWarned.has(goal.id)) {
      goalJudgeClientWarned.add(goal.id)
      const t = await getRuntimeTranslator("goal")
      await appendCard(t("card.noJudge"))
    }
    return false
  }
  const lastResponse = extractAssistantText(assistant)
  const ac = new AbortController()
  const unregister = runtime.registerAbortController(goal.id, ac)
  let outcome: Awaited<ReturnType<typeof handleTurnComplete>>
  try {
    outcome = await handleTurnComplete({
      goalId: goal.id,
      lastResponse,
      tokensDelta: input.tokensDelta,
      budgetExceeded: input.budgetExceeded,
      modelMessageId: assistant?.id,
      judgeClient,
      signal: ac.signal,
      capturedGenerationId: goal.generationId,
      firer: defaultLifecycleFirer,
      hookContext: { agentId: "goal-judge", agentKind: "goal-judge", sessionId: goal.id },
    })
  } finally {
    unregister()
  }
  if (!isCurrent()) return false
  if (outcome.kind === "exit") {
    if (outcome.awaitingAcceptance) {
      const t = await getRuntimeTranslator("goal")
      await appendCard(`⏸️ **${t("acceptance.title")}**\n\n> ${outcome.reason}`)
    } else {
      await appendCard(renderGoalExitCard(outcome.resultingStatus, outcome.reason))
    }
  }
  if (outcome.kind !== "continue") return false
  const suggested = goal.config.adaptivePacing ? parseSuggestedDelay(lastResponse) : null
  scheduleGoalContinuation(goal, outcome.userMessage, input.sendRef, suggested?.ms, input.ownedRef)
  return true
}

/**
 * Stop the turn a goal past its deadline is running in `sessionId`, as the
 * composer's Stop would. An idle conversation has none to stop.
 */
async function stopGoalTurn(sessionId: string): Promise<void> {
  const status = sessionStatusOf(sessionId)
  if (status === "streaming" || status === "awaiting_approval" || isChatTurnQueued(sessionId)) {
    await stopChatTurn(sessionId)
  }
}

/**
 * Schedule (or hold/defer) a goal continuation per the pacing gate
 * (ADR-0019). Re-reads the goal each attempt so a pause/stop between
 * the turn-driver decision and dispatch cancels cleanly. Re-entrant: a defer
 * timer re-invokes this, and a fresh turn supersedes any prior pending one.
 *
 * The goal goes on while its conversation is not the one in front: every
 * continuation names the goal's own session, so it never lands in another.
 * From here until the next turn settles, the goal's wall-clock deadline is
 * guarded: a wait or a turn that runs past it ends the goal as `timed_out`.
 */
export function scheduleGoalContinuation(
  source: Pick<Goal, "id" | "generationId" | "sessionId">,
  userMessage: string,
  sendRef: React.MutableRefObject<SendFn | null>,
  suggestedDelayMs?: number,
  /** The settling turn's lease; only an immediate send may join it. */
  ownedRef?: React.MutableRefObject<SendFn | null>
): void {
  const { id: goalId, sessionId, generationId } = source
  void (async () => {
    const goal = await getGoalRuntime().getActiveGoalForSession(sessionId)
    if (
      !goal ||
      goal.id !== goalId ||
      goal.generationId !== generationId ||
      goal.awaitingInstruction ||
      goal.awaitingAcceptance
    )
      return
    clearPendingContinuation(goalId)
    guardGoalTurn(goal)

    const gate = gateContinuation(
      goal,
      Date.now(),
      goalLastContinuationAt.get(goalId),
      suggestedDelayMs
    )
    // Stamp nextContinuationAt (+ audit on defer) so the pill can show the
    // schedule — best-effort, runs in the background.
    void getGoalRuntime().recordPacingDecision(goalId, gate, suggestedDelayMs)
    // The continuation is this goal's conversation's, whichever one is in
    // front when it goes out.
    const continueGoal = { skipUserAppend: true, sessionId, goalTurn: { id: goalId, generationId } }
    if (gate.kind === "send") {
      goalLastContinuationAt.set(goalId, Date.now())
      void (ownedRef ?? sendRef)
        .current?.(userMessage, undefined, continueGoal)
        ?.catch(() => undefined)
    } else if (gate.kind === "hold") {
      // Wait for the user to click "Continue" on the status pill.
      const heldGeneration = goal.generationId
      const unsub = getGoalRuntime().onManualContinue(goalId, () => {
        clearPendingContinuation(goalId)
        void (async () => {
          // The click can come long after the hold: a pause, Stop or new
          // objective since then means there is nothing to continue.
          const current = await getGoalRuntime().getActiveGoalForSession(sessionId)
          if (!current || current.id !== goalId || current.generationId !== heldGeneration) return
          goalLastContinuationAt.set(goalId, Date.now())
          await sendRef.current?.(userMessage, undefined, continueGoal)
        })().catch(() => undefined)
      })
      goalManualUnsub.set(goalId, unsub)
    } else {
      // defer — re-gate at untilMs (quiet-hours window end / interval gap /
      // model-suggested delay). The suggestion threads through the timer
      // recursion so the re-gate sees the same request.
      const delay = Math.max(0, gate.untilMs - Date.now())
      const timer = setTimeout(() => {
        goalDeferTimers.delete(goalId)
        scheduleGoalContinuation(source, userMessage, sendRef, suggestedDelayMs)
      }, delay)
      goalDeferTimers.set(goalId, timer)
    }
  })()
}

/** Active defer timers, per self-paced loop. */
export const loopDeferTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** Tear down any pending continuation timer for a loop. */
export function clearPendingLoopContinuation(loopId: string): void {
  const timer = loopDeferTimers.get(loopId)
  if (timer) {
    clearTimeout(timer)
    loopDeferTimers.delete(loopId)
  }
}

/**
 * Schedule (or defer) a self-paced loop continuation. Mirrors
 * `scheduleGoalContinuation`: re-reads the loop each attempt so a
 * pause/stop between the turn-driver decision and dispatch cancels
 * cleanly; the defer timer re-invokes this to re-gate.
 */
export function scheduleLoopContinuation(
  loopId: string,
  sessionId: string,
  userMessage: string,
  sendRef: React.MutableRefObject<SendFn | null>,
  /** The settling turn's lease; only an immediate send may join it. */
  ownedRef?: React.MutableRefObject<SendFn | null>
): void {
  clearPendingLoopContinuation(loopId)
  void (async () => {
    const loop = await getLoopRuntime().getActiveLoopForSession(sessionId)
    // Loop paused/stopped/replaced → drop silently. Like a goal's, its
    // continuation names its own session, so it goes on in the background.
    if (!loop || loop.id !== loopId) return

    const gate = gateLoopContinuation(loop, Date.now())
    if (gate.kind === "send") {
      void (ownedRef ?? sendRef)
        .current?.(userMessage, undefined, { skipUserAppend: true, sessionId })
        ?.catch(() => undefined)
    } else {
      const delay = Math.max(0, gate.untilMs - Date.now())
      const timer = setTimeout(() => {
        loopDeferTimers.delete(loopId)
        scheduleLoopContinuation(loopId, sessionId, userMessage, sendRef)
      }, delay)
      loopDeferTimers.set(loopId, timer)
    }
  })()
}

/**
 * System card for a /loop terminal state. Hard-coded English, consistent
 * with the goal exit card below and the slash-command cards.
 */
export function renderLoopExitCard(resultingStatus: LoopStatus, reason: string): string {
  const head: Record<string, string> = {
    completed: "✅ **Loop completed**",
    iteration_limited: "🛑 **Loop stopped — iteration cap reached**",
    budget_limited: "🛑 **Loop stopped — token budget reached**",
    expired: "⏱️ **Loop stopped — 7-day expiry**",
    stopped: "⏹️ **Loop stopped**",
    error: "⚠️ **Loop stopped — repeated trailer parse failures**",
  }
  const title = head[resultingStatus] ?? `🔁 **Loop ${resultingStatus}**`
  return reason ? `${title}\n\n> ${reason}` : title
}

/**
 * System card for a plan that finished under the in-session driver. Hard-coded
 * English, consistent with the goal / loop exit cards above and the
 * slash-command cards in `lib/slash-commands/actions/plan.ts`.
 */
export function renderPlanExitCard(title: string, status: PlanStatus, reason: string): string {
  const head =
    status === "completed"
      ? "📋 **Plan completed**"
      : status === "failed"
        ? "🛑 **Plan stopped — a step failed**"
        : `📋 **Plan ${status}**`
  return `${head} — ${title}\n\n_${reason}_`
}

/**
 * Render the system-message card shown when the `/goal` loop reaches a
 * terminal/exit state. Hard-coded English for Phase 1, consistent with the
 * existing slash-command cards in `lib/slash-commands/actions/goal.ts`; both
 * get i18n-wired together in the ADR-0019 console phase.
 */
export function renderGoalExitCard(resultingStatus: GoalStatus, reason: string): string {
  const head: Record<string, string> = {
    completed: "✅ **Goal completed**",
    turn_limited: "🛑 **Goal stopped — turn budget reached**",
    budget_limited: "🛑 **Goal stopped — token budget reached**",
    timed_out: "⏱️ **Goal stopped — timed out**",
    stopped: "⏹️ **Goal stopped**",
    preempted: "✋ **Goal preempted**",
    paused: "⏸️ **Goal paused — judge needs attention**",
  }
  const title = head[resultingStatus] ?? `🎯 **Goal ${resultingStatus}**`
  return reason ? `${title}\n\n> ${reason}` : title
}
