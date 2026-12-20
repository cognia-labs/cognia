"use client"

/**
 * Pinned plan-approval gate for direct chat — the desktop analogue of the CLI's
 * `PlanApprovalOverlay`. When a plan-mode turn ends, `captureExitPlanMode`
 * writes a draft `AgentPlan` (status `awaiting_approval`) to Dexie; this dock
 * reads it live via {@link useSessionPlan} and renders {@link PlanApprovalCard}
 * above the composer (the slot it shares with the tracker and composer docks)
 * with Claude-Code-style options:
 *
 *   - Yes, auto-accept edits   → approve, resume in `acceptEdits`
 *   - Yes, review each edit    → approve, resume in `default` (each edit prompts)
 *   - Approve & fully automated → approve, resume in `auto` (overflow menu)
 *   - No, keep planning        → plan back to `draft`, stay in plan mode;
 *                                feedback (if any) is sent as a normal user turn
 *   - Reject (+ optional reason) → terminal `rejected` (confirmed in the card)
 *   - Edit                     → the "Write a plan" editor, pre-filled, amends
 *                                the plan in place after re-validating it
 *   - Refine / inline edit     → re-plan in place / updatePlanDraft
 *   - Open in side panel       → the dock's Tasks panel, full height
 *
 * The dock owns this conversation's decisions, and registers them in
 * `plan-decision-store` so the Tasks panel can offer the same ones on the same
 * handlers. While that panel is on screen beside the conversation (desktop),
 * the card here folds to one line — "plan awaiting approval · review it on the
 * right" with the primary approve — so the document is shown once.
 *
 * Inline edits autosave while the user reads, so they are serialized on one
 * chain and applied to the row as it is *now* (never to the live-query
 * snapshot a closure saw). Every decision first waits for that chain and
 * re-reads the plan: an edit typed a moment before clicking Approve is what
 * gets approved, and what the resume prompt embeds.
 *
 * In-session first step: when the chat refuses the step's turn, the step is
 * failed (`dispatch_failed`) and the plan halts on it, so the tracker card
 * shows the error with retry / skip / mark done / cancel — rather than an
 * `executing` plan with a step `in_progress` that no turn is running.
 *
 * Direct chat drives approval directly on the Dexie row (unlike the *team* flow,
 * there is no blocked runtime waiter — the plan-mode turn already ended), then
 * asks the host to resume the chat turn via `onResume`.
 */

import { Surface } from "@/components/surface/surface"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import { PlanApprovalCard, type PlanEditPatch, type PlanResumeMode } from "./plan-approval-card"
import { PlanComposerDialog } from "./plan-composer-dialog"
import { useSessionPlan } from "@/hooks/agent/use-session-plan"
import {
  getPlanRuntime,
  readPlanChatResumeFailure,
  type PlanChatResumeFailure,
} from "@/lib/agent/plan/runtime"
import { Button } from "@/components/ui/button"
import { applyPlanEditPatch, planEditsSettled } from "@/lib/agent/plan/draft-edit"
import { revealSessionPanel } from "@/lib/artifacts/reveal"
import { SESSION_TASKS_PANEL_ID } from "@/lib/artifacts/session-workbench-scope-key"
import { useSessionPanelShowing } from "@/hooks/artifacts/use-session-panel-showing"
import { usePlanDecisionStore, type PlanDecisionHandlers } from "@/stores/agent/plan-decision-store"
import { mobileTransition } from "@/lib/ui/motion"
import { resolvePlanHtmlStyle } from "@/lib/agent/plan/plan-html"
import { readChatHandoff } from "@/lib/agent/plan/chat-handoff"
import { resolvePlanStrategy } from "@/lib/agent/plan/strategy"
import {
  PlanApprovalBlockedError,
  planApprovalBlockedMessage,
} from "@/lib/agent/plan/sub-workflow-binding"
import { chatPlanStepHooks, type PlanStepTurn } from "@/lib/agent/plan/turn-driver"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import {
  buildPlanApprovedPrompt,
  resolvePlanApprovedPrompt,
} from "@/lib/agent/plan/approval-prompts"
import { useSettingsStore } from "@/stores/settings"
import type { ChatSession } from "@cognia/agent-config-types"
import type { AgentPlan, PlanRefinementType } from "@cognia/plugin-contract/types/agent/plan"

export interface PlanApprovalDockProps {
  sessionId: string
  /** The bound session (for refine model resolution); may be null in split panes. */
  session?: ChatSession | null
  /**
   * Resume the chat turn after approval. The host switches the session's
   * permission mode to `mode` and sends `prompt` as a fresh turn without an
   * optimistic user bubble. `planStep` names the in-session plan step that
   * turn runs, so the turn settles that step and no other.
   */
  onResume: (prompt: string, mode: PlanResumeMode, planStep?: PlanStepTurn) => void | Promise<void>
  /**
   * "Keep planning" feedback channel: the host sends `feedback` as a NORMAL
   * user turn (user bubble, session stays in plan mode). Optional — without
   * it, keep-planning still defers the plan; the feedback is only logged.
   */
  onSendPlanFeedback?: (feedback: string) => void | Promise<void>
}

export function PlanApprovalDock({
  sessionId,
  session,
  onResume,
  onSendPlanFeedback,
}: PlanApprovalDockProps) {
  const t = useTranslations("plan")
  const reduceMotion = useReducedMotion()
  const plan = useSessionPlan(sessionId)
  const appSettings = useSettingsStore((s) => s.settings)
  // Where the implementing turn's wording resolves (ADR-0236): this chat and
  // its workspace.
  const workspaceId = session?.projectId
  const promptContext = useMemo(
    () => ({ sessionId, ...(workspaceId ? { workspaceId } : {}) }),
    [sessionId, workspaceId]
  )
  // What is in flight for which plan: a decision (approve / keep planning /
  // reject / retry) or a refinement. Inline edits never set it — they are
  // serialized on `editChain` instead, so autosaves do not flicker the card.
  const [pending, setPending] = useState<{ planId: string; kind: "decide" | "refine" } | null>(null)
  const busy = !!plan && pending?.planId === plan.id
  const refining = busy && pending?.kind === "refine"
  const editChain = useRef<Promise<void>>(Promise.resolve())
  // One number per editor session: the dialog is keyed on it, so each Edit
  // opens the "Write a plan" form fresh from the plan as it is now.
  const [editorSession, setEditorSession] = useState<number | null>(null)
  const [localFailure, setLocalFailure] = useState<
    (PlanChatResumeFailure & { planId: string }) | null
  >(null)
  const resumeFailure = plan
    ? localFailure?.planId === plan.id
      ? localFailure
      : readPlanChatResumeFailure(plan)
    : null

  const rememberResumeFailure = async (planId: string, failure: PlanChatResumeFailure) => {
    setLocalFailure({ ...failure, planId })
    await getPlanRuntime()
      .setChatResumeFailure(planId, failure)
      .catch(() => undefined)
  }
  // One auto-resume attempt per mounted dock (belt-and-braces on top of the
  // metadata stamp, which is the cross-remount guard).
  const autoResumedRef = useRef<string | null>(null)

  // requireApproval=false: an exit-plan capture lands `approved` (never
  // `awaiting_approval`), so no card renders — auto-resume the implementing
  // turn instead of dead-ending. The metadata stamp makes this idempotent
  // across remounts. Registered BEFORE the early-return gate (hook order);
  // all gating (incl. the ref read) happens inside the effect.
  useEffect(() => {
    if (!plan || plan.status !== "approved" || plan.source !== "exit_plan_mode") return
    if (autoResumedRef.current === plan.id) return
    if (
      plan.config.requireApproval !== false ||
      plan.metadata?.autoResumedAt ||
      readPlanChatResumeFailure(plan)
    )
      return
    autoResumedRef.current = plan.id
    const planId = plan.id
    const metadata = plan.metadata
    void (async () => {
      // Resolution never throws: a broken override falls back to the shipped text.
      const prompt = await resolvePlanApprovedPrompt(promptContext)
      let handedOff = false
      try {
        await getPlanRuntime().updatePlanDraft(planId, {
          metadata: { ...metadata, autoResumedAt: Date.now() },
        })
        // The plan now runs as this turn (`chat-handoff.ts`): executing until
        // the turn ends, then completed — or paused for a resume.
        handedOff = Boolean(
          await getPlanRuntime().startChatHandoff(planId, { prompt, mode: "acceptEdits" })
        )
        await onResume(prompt, "acceptEdits")
      } catch {
        setLocalFailure({ planId, prompt, mode: "acceptEdits" })
        if (handedOff) {
          await getPlanRuntime()
            .settleChatHandoff(planId, "failed")
            .catch(() => undefined)
        } else {
          await getPlanRuntime()
            .setChatResumeFailure(planId, { prompt, mode: "acceptEdits" })
            .catch(() => undefined)
        }
      }
    })()
  }, [plan, onResume, promptContext])

  // Only gate on a plan that is actually awaiting a decision — after approval the
  // row becomes `approved` (still "open"), so gating here also prevents the dock
  // from lingering or firing a second resume turn. Keep-planning flips the row
  // back to `draft`, which this gate also hides.
  const visible = !!plan && (plan.status === "awaiting_approval" || !!resumeFailure)

  /**
   * The plan as a decision must see it: after every queued inline edit has
   * landed, re-read from the runtime (the live-query snapshot can be a write
   * behind). Falls back to the snapshot when the row cannot be read.
   */
  const settledPlan = async (snapshot: AgentPlan): Promise<AgentPlan> => {
    await editChain.current.catch(() => undefined)
    // The side panel edits the same draft through its own path.
    await planEditsSettled(snapshot.id)
    return (await getPlanRuntime().getPlan(snapshot.id)) ?? snapshot
  }

  const handleRetryResume = async (snapshot: AgentPlan, failure: PlanChatResumeFailure) => {
    if (busy) return
    setPending({ planId: snapshot.id, kind: "decide" })
    const handoff = readChatHandoff(snapshot)
    try {
      // Clear before sending; a failed metadata write cannot leave a stale
      // retry record behind after the model already accepted the continuation.
      // A handed-off plan goes back to executing with it (only the new turn
      // settles it).
      if (handoff) await getPlanRuntime().resumeChatHandoff(snapshot.id)
      else await getPlanRuntime().setChatResumeFailure(snapshot.id, null)
      await onResume(failure.prompt, failure.mode)
      setLocalFailure(null)
    } catch {
      if (handoff) {
        setLocalFailure({ ...failure, planId: snapshot.id })
        await getPlanRuntime()
          .settleChatHandoff(snapshot.id, "failed")
          .catch(() => undefined)
      } else {
        await rememberResumeFailure(snapshot.id, failure)
      }
      setPending(null)
    }
  }

  /** "Mark done" on a handed-off plan whose turn stopped: the user's verdict. */
  const handleMarkDone = async (snapshot: AgentPlan) => {
    if (busy) return
    setPending({ planId: snapshot.id, kind: "decide" })
    try {
      await getPlanRuntime().completeChatHandoff(snapshot.id)
      setLocalFailure(null)
    } catch {
      toast.error(t("stepFailure.actionFailed"))
    } finally {
      setPending(null)
    }
  }

  const handleApprove = async (snapshot: AgentPlan, mode: PlanResumeMode) => {
    if (busy) return
    setPending({ planId: snapshot.id, kind: "decide" })
    let continuation: PlanChatResumeFailure | null = null
    let inSessionStep: PlanStepTurn | null = null
    let handedOff = false
    try {
      const current = await settledPlan(snapshot)
      // Which executor owns this plan is decided BEFORE approving, from the
      // pure resolver — calling `startPlan` blind would hand an `orchestrated`
      // plan to the workflow runtime while we also send an implementing turn,
      // i.e. execute it twice.
      const strategy = resolvePlanStrategy(current)
      await getPlanRuntime().approvePlan(current.id)
      if (strategy === "in_session") {
        // Conversational path (ADR-0045 §2): the runtime marks the plan
        // executing + its first step in progress and hands back that step's
        // turn text; `handlePlanTurnComplete` in the chat hook advances from
        // there, one visible turn per step.
        const started = await getPlanRuntime().startPlan(
          current.id,
          await chatPlanStepHooks(current.id, current.sessionId)
        )
        // The runtime may still hand the plan to the orchestrator (its steps
        // changed since the resolver ran); only that falls through to the
        // implementing turn below. Every other in-session answer is final: a
        // first step dispatched here, or a run that stopped before one — a
        // `UserPromptSubmit` hook paused it, every step was already done, it failed
        // or the row moved. Sending the implementing turn then would run the
        // very plan a hook just held.
        if (started?.strategy !== "orchestrated") {
          if (
            started?.status === "executing" &&
            started.userMessage &&
            started.stepId &&
            started.generationId
          ) {
            inSessionStep = {
              planId: current.id,
              stepId: started.stepId,
              generationId: started.generationId,
            }
            continuation = { prompt: started.userMessage, mode }
            await onResume(continuation.prompt, mode, inSessionStep)
            return
          }
          reportStartWithoutStep(started)
          setPending(null)
          return
        }
      }
      // Orchestrated / exit-plan-mode parity: one implementing turn that asks
      // the model to work the approved plan through itself. The plan runs as
      // that turn (`chat-handoff.ts`): executing now, completed when the turn
      // ends cleanly, paused (Resume / Mark done) when it fails or is stopped.
      continuation = { prompt: await buildPlanApprovedPrompt(current, promptContext), mode }
      handedOff = Boolean(await getPlanRuntime().startChatHandoff(current.id, continuation))
      await onResume(continuation.prompt, mode)
      // Leave `pending` set — approvePlan flips the status so this dock unmounts.
    } catch (error) {
      if (error instanceof PlanApprovalBlockedError) {
        // Approval refused before anything changed: a sub-workflow step's
        // workflow is not published. The plan stays where it was and
        // the dock stays up; say which step and what to do.
        const { key, values } = planApprovalBlockedMessage(error)
        toast.error(t(`approvalBlocked.${key}`, values))
      } else if (inSessionStep) {
        // The step is already `in_progress`: record why its turn never went
        // out, which halts the plan on it with the tracker's failure card.
        await getPlanRuntime()
          .failInSessionStep(snapshot.id, {
            stepId: inSessionStep.stepId,
            cause: "dispatch_failed",
            detail: error instanceof Error ? error.message : String(error),
            capturedGenerationId: inSessionStep.generationId,
          })
          .catch(() => undefined)
      } else if (continuation && handedOff) {
        setLocalFailure({ ...continuation, planId: snapshot.id })
        await getPlanRuntime()
          .settleChatHandoff(snapshot.id, "failed")
          .catch(() => undefined)
      } else if (continuation) {
        await rememberResumeFailure(snapshot.id, continuation)
      }
      setPending(null)
    }
  }

  /** Say why approving started no step: the plan is not running a turn now. */
  const reportStartWithoutStep = (
    started: Awaited<ReturnType<ReturnType<typeof getPlanRuntime>["startPlan"]>>
  ) => {
    if (!started) {
      toast.error(t("approval.start.missing"))
    } else if (started.status === "paused") {
      toast.warning(
        started.reason
          ? t("approval.start.pausedWithReason", { reason: started.reason })
          : t("approval.start.paused")
      )
    } else if (started.status === "completed") {
      toast.success(t("approval.start.completed"))
    } else if (started.status === "failed") {
      // The driver's reason is a fixed English sentence; the hook's (above)
      // is what its author wrote, so only that one is shown.
      toast.error(t("approval.start.failed"))
    } else {
      toast.error(t("approval.start.notStarted"))
    }
  }

  const handleKeepPlanning = async (snapshot: AgentPlan, feedback?: string) => {
    if (busy) return
    setPending({ planId: snapshot.id, kind: "decide" })
    try {
      await editChain.current.catch(() => undefined)
      await planEditsSettled(snapshot.id)
      await getPlanRuntime().keepPlanning(snapshot.id, feedback)
      if (feedback && onSendPlanFeedback) await onSendPlanFeedback(feedback)
      // keepPlanning flips the row to `draft`, unmounting the dock.
    } catch {
      setPending(null)
    }
  }

  const handleReject = async (snapshot: AgentPlan, reason?: string) => {
    if (busy) return
    setPending({ planId: snapshot.id, kind: "decide" })
    try {
      await editChain.current.catch(() => undefined)
      await planEditsSettled(snapshot.id)
      // Terminal `rejected`: the row leaves the open-plan slot and this dock
      // unmounts on the live query.
      await getPlanRuntime().rejectPlan(snapshot.id, reason)
    } catch {
      toast.error(t("approval.rejectFailed"))
    } finally {
      setPending(null)
    }
  }

  /**
   * Shared with the dock's plan panel: a markdown edit carries the raw body; a
   * step edit carries the titles. Either way the same linear agent_turn chain
   * is re-derived so execution stays in sync with what the user sees, and
   * `userEdited` marks the draft as adjusted. Rejects (so the document shows
   * "Save failed", not "Saved") when the plan stopped awaiting approval.
   */
  const handleEdit = (planId: string, patch: PlanEditPatch): Promise<void> => {
    const run = editChain.current
      .catch(() => undefined)
      .then(async () => {
        const current = await getPlanRuntime().getPlan(planId)
        if (!current || current.status !== "awaiting_approval") {
          throw new Error("plan is no longer awaiting approval")
        }
        await applyPlanEditPatch(current, patch)
      })
    editChain.current = run
    return run
  }

  const handleRefine = async (snapshot: AgentPlan, type: PlanRefinementType, feedback?: string) => {
    if (busy) return
    const client = buildUtilityLlmClient({
      session: session ?? null,
      appSettings,
      featureId: "plan-refine",
    })
    if (!client) {
      toast.error(t("approval.refineUnavailable"))
      return
    }
    setPending({ planId: snapshot.id, kind: "refine" })
    try {
      // Refine the plan as edited, not as it was before the last autosave.
      await editChain.current.catch(() => undefined)
      await planEditsSettled(snapshot.id)
      await getPlanRuntime().refinePlan(
        {
          planId: snapshot.id,
          refinementType: type,
          trigger: "manual",
          customInstructions: feedback,
        },
        client
      )
    } catch {
      toast.error(t("approval.refineFailed"))
    } finally {
      setPending(null)
    }
  }

  // Offer these decisions to the Tasks panel (one owner per session). The
  // registered object is stable per plan; each call reads the latest closures.
  const latestDecisions = useRef<Omit<PlanDecisionHandlers, "planId"> | null>(null)
  useEffect(() => {
    latestDecisions.current = plan
      ? {
          approve: (mode) => void handleApprove(plan, mode),
          keepPlanning: (feedback) => void handleKeepPlanning(plan, feedback),
          reject: (reason) => void handleReject(plan, reason),
          refine: (type, feedback) => void handleRefine(plan, type, feedback),
          edit: (patch) => handleEdit(plan.id, patch),
          openEditor: () => setEditorSession(Date.now()),
        }
      : null
  })
  const awaitingPlanId = plan?.status === "awaiting_approval" ? plan.id : null
  useEffect(() => {
    if (!awaitingPlanId) return
    const latest = () => latestDecisions.current
    return usePlanDecisionStore.getState().register(sessionId, {
      planId: awaitingPlanId,
      approve: (mode) => latest()?.approve(mode),
      keepPlanning: (feedback) => latest()?.keepPlanning(feedback),
      reject: (reason) => latest()?.reject(reason),
      refine: (type, feedback) => latest()?.refine(type, feedback),
      edit: (patch) => latest()?.edit(patch) ?? Promise.reject(new Error("plan dock unmounted")),
      openEditor: () => latest()?.openEditor(),
    })
  }, [sessionId, awaitingPlanId])
  useEffect(() => {
    usePlanDecisionStore.getState().setPending(sessionId, { busy, refining })
  }, [sessionId, busy, refining])

  const panelShowing = useSessionPanelShowing(sessionId, SESSION_TASKS_PANEL_ID)

  let content: ReactNode = null
  if (visible && plan && resumeFailure) {
    const failure = resumeFailure
    content = (
      <Surface
        role="alert"
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2"
      >
        <p className="min-w-[12rem] flex-1 text-sm text-muted-foreground">
          {readChatHandoff(plan) ? t("approval.handoffStopped") : t("approval.resumeFailed")}
        </p>
        <div className="flex shrink-0 items-center gap-2">
          {readChatHandoff(plan) ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void handleMarkDone(plan)}
              data-testid="plan-handoff-mark-done"
            >
              {t("stepFailure.markDone")}
            </Button>
          ) : null}
          <Button size="sm" disabled={busy} onClick={() => void handleRetryResume(plan, failure)}>
            {t("tracker.resume")}
          </Button>
        </div>
      </Surface>
    )
  } else if (visible && plan && panelShowing) {
    // The Tasks panel beside the conversation shows the document and every
    // decision; here only the line that says so, with the primary approve.
    content = (
      <Surface
        role="status"
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-border/70 px-3 py-2"
        data-testid="plan-approval-compact"
      >
        <p className="min-w-[12rem] flex-1 truncate text-sm text-muted-foreground">
          {t("approval.reviewInPanel", { title: plan.title })}
        </p>
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void handleApprove(plan, "acceptEdits")}
          data-testid="plan-approval-compact-approve"
        >
          {t("approval.approveAcceptEdits")}
        </Button>
      </Surface>
    )
  } else if (visible && plan) {
    content = (
      <div data-testid="plan-approval-dock">
        <PlanApprovalCard
          plan={plan}
          disabled={busy}
          refining={refining}
          onApprove={(mode) => void handleApprove(plan, mode)}
          onKeepPlanning={(feedback) => void handleKeepPlanning(plan, feedback)}
          onReject={(reason) => void handleReject(plan, reason)}
          onOpenEditor={() => setEditorSession(Date.now())}
          onOpenPanel={() => revealSessionPanel(sessionId, SESSION_TASKS_PANEL_ID)}
          onRefine={(type, feedback) => void handleRefine(plan, type, feedback)}
          onEdit={(patch) => handleEdit(plan.id, patch)}
          interactiveView={appSettings?.planSettings?.interactiveHtmlView === true}
          interactiveStyle={resolvePlanHtmlStyle(appSettings?.planSettings?.interactiveHtmlStyle)}
        />
      </div>
    )
  }

  // The editor opens from the card or from the Tasks panel (through the
  // registry), so it lives outside whichever face the dock is showing.
  const editor =
    editorSession !== null && plan ? (
      <PlanComposerDialog
        key={editorSession}
        sessionId={sessionId}
        {...(plan.characterId ? { characterId: plan.characterId } : {})}
        open
        onOpenChange={(open) => {
          if (!open) setEditorSession(null)
        }}
        editPlan={plan}
      />
    ) : null

  // Rises in and folds away (height → 0) so the transcript above slides into
  // the freed space instead of jumping when a decision unmounts the card.
  return (
    <>
      <AnimatePresence initial={false}>
        {content && plan && (
          <motion.div
            key={`${plan.id}:${resumeFailure ? "retry" : panelShowing ? "compact" : "review"}`}
            className="overflow-hidden pb-2"
            initial={reduceMotion ? false : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0, height: "auto" }}
            exit={reduceMotion ? { opacity: 0 } : { opacity: 0, height: 0, paddingBottom: 0 }}
            transition={mobileTransition("fast")}
          >
            {content}
          </motion.div>
        )}
      </AnimatePresence>
      {editor}
    </>
  )
}
