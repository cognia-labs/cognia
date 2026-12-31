/**
 * Side-channel notifications for plan lifecycle transitions (ADR-0045 §5).
 *
 * Extracted from `runtime.ts` so the in-session turn driver — which owns the
 * terminal transition for the conversational path exactly as the runtime owns
 * it for the orchestrated path — fires the SAME companion event, scheduler
 * event and notification-center row. Two executors, one notification contract;
 * a plan that finished in chat must be indistinguishable, to a remote watcher
 * or an event-triggered scheduled task, from one that finished under the
 * orchestrator.
 *
 * Three fan-outs:
 *   • `plan://status`      — live companion WS frame (`event_channels.rs`).
 *   • `plan:completed`     — scheduler event, so event-triggered tasks chain.
 *   • notification center  — a durable row a human actually sees when the app
 *     is not in front of them. A plan waiting for approval is `directed` and
 *     carries Approve / Reject actions; an in-session plan halted on a failed
 *     step is `directed` (it waits on the user); a terminal plan is ambient.
 *
 * Every one is best-effort by design: the Dexie write already succeeded, so a
 * transport hiccup must never surface as a failed plan.
 */

import type {
  AgentPlan,
  PlanStatus,
  PlanStep,
  PlanStepHalt,
} from "@cognia/plugin-contract/types/agent/plan"
import type { TaskEventOutcome } from "@cognia/plugin-contract/types/scheduler/index"
import { isTauri } from "@/lib/platform/detect"
import { registerNotificationCommand } from "@/lib/notifications/action-registry"

/**
 * Broadcast a plan status snapshot to companion WebSocket subscribers as a
 * `plan://status` Tauri event so a remote watcher sees transitions live.
 * Mirrors `lib/goal/runtime.ts:emitGoalStatus`: lazy Tauri import so the web
 * build stays decoupled; failures are swallowed.
 */
export async function emitPlanStatus(plan: AgentPlan | null | undefined): Promise<void> {
  if (!plan) return
  if (!isTauri()) return
  try {
    const moduleId = "@tauri-apps/api/event"
    const mod = (await import(/* webpackIgnore: true */ moduleId)) as {
      emit: (event: string, payload: unknown) => Promise<void>
    }
    await mod.emit("plan://status", {
      planId: plan.id,
      sessionId: plan.sessionId,
      status: plan.status,
    })
  } catch {
    // Tauri unavailable or transport hiccup — best effort.
  }
}

/**
 * Tell the scheduled tasks that listen for it that a plan's run ended. `plan`
 * is the row before it became terminal: its generation names this run of it.
 * Lazy import + best-effort, mirroring the goal completion linkage.
 */
export async function emitPlanCompletedSchedulerEvent(
  plan: AgentPlan,
  status: PlanStatus,
  outcome: TaskEventOutcome
): Promise<void> {
  try {
    const [{ emitRunCompleted }, { schedulesBehind }] = await Promise.all([
      import("@/lib/scheduler/event-integration"),
      import("@/lib/scheduler/run-cause"),
    ])
    const runId = `${plan.id}:${plan.generationId}`
    await emitRunCompleted({
      type: "plan:completed",
      runId,
      outcome,
      source: "plan",
      cause: plan.cause ?? {
        rootExecutionId: runId,
        ancestors: await schedulesBehind({ sessionId: plan.sessionId }),
      },
      data: { planId: plan.id, status },
    })
  } catch {
    // Scheduler unavailable (e.g. web-only path) — best-effort.
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Notification center (ADR-0042)
// ─────────────────────────────────────────────────────────────────────────────

/** Notification-action command key (persisted on center rows). */
export const PLAN_RESPOND_COMMAND = "plan.approval.respond"

/** Copy is English by precedent for runtime notifications (TeamNotifier, approval-notify). */
const TERMINAL_COPY: Partial<Record<PlanStatus, { level: "success" | "error"; verb: string }>> = {
  completed: { level: "success", verb: "completed" },
  failed: { level: "error", verb: "failed" },
  cancelled: { level: "success", verb: "was cancelled" },
  rejected: { level: "success", verb: "was rejected" },
}

async function centerNotify(
  input: Parameters<typeof import("@/lib/notifications/runtime").notify>[0],
  plan: AgentPlan
) {
  const { notify } = await import("@/lib/notifications/runtime")
  return notify(input, { personalContext: { executionRunId: `execution:plan:${plan.id}` } })
}

/**
 * A plan is waiting for a human. Directed (counts toward the badge) and
 * carries the two decisions inline, so the answer does not require finding the
 * originating chat session first.
 */
const AGENT_PLAN_DOC_EXCERPT_LIMIT = 1_600

export async function notifyPlanAwaitingApproval(plan: AgentPlan): Promise<void> {
  if (plan.status !== "awaiting_approval") return
  try {
    const rawPlanText =
      typeof plan.metadata?.planText === "string" && plan.metadata.planText.trim()
        ? plan.metadata.planText.trim()
        : undefined
    const planTruncated = Boolean(rawPlanText && rawPlanText.length > AGENT_PLAN_DOC_EXCERPT_LIMIT)
    await centerNotify(
      {
        source: "session",
        level: "warning",
        title: `Plan awaiting approval: ${plan.title}`,
        body: `${plan.totalSteps} step(s) · ${plan.source.replace(/_/g, " ")}`,
        href: `/?session=${plan.sessionId}`,
        dedupeKey: `plan-approval:${plan.id}`,
        groupKey: plan.sessionId,
        directed: true,
        icon: "ListChecks",
        sourceRef: { kind: "plan", id: plan.id },
        meta: {
          cardKind: "agent_plan_approval",
          planId: plan.id,
          title: plan.title,
          ...(plan.description?.trim()
            ? { description: plan.description.trim().slice(0, 400) }
            : {}),
          source: plan.source,
          executionMode: plan.executionMode ?? "auto",
          totalSteps: plan.totalSteps,
          steps: (Array.isArray(plan.steps) ? plan.steps : []).slice(0, 12).map((step) => ({
            id: step.id,
            title: step.title,
            kind: step.kind,
          })),
          ...(rawPlanText
            ? {
                planText: rawPlanText.slice(0, AGENT_PLAN_DOC_EXCERPT_LIMIT),
                planTruncated,
              }
            : {}),
        },
        actions: [
          {
            id: "approve",
            label: "Approve",
            command: PLAN_RESPOND_COMMAND,
            args: { planId: plan.id, decision: "approve" },
            variant: "primary",
          },
          {
            id: "keep_planning",
            label: "Keep planning",
            command: PLAN_RESPOND_COMMAND,
            args: { planId: plan.id, decision: "keep_planning" },
            variant: "secondary",
          },
          {
            // A real rejection (terminal `rejected`), not a disguised cancel.
            id: "reject",
            label: "Reject",
            command: PLAN_RESPOND_COMMAND,
            args: { planId: plan.id, decision: "reject" },
            variant: "secondary",
          },
        ],
      },
      plan
    )
  } catch {
    // Center unavailable (headless / web) — the dock still shows the plan.
  }
}

/**
 * An approval answered from outside the dock was refused: a `sub_workflow`
 * step's workflow is not published. Directed, because the plan is still
 * waiting for the person who just tried to approve it, and in the UI's locale,
 * because it tells them what to change. Replaces the awaiting-approval row's
 * slot (same dedupe key) only for that row's lifetime: the plan is still
 * awaiting approval, so approving again from the dock stays possible.
 */
export async function notifyPlanApprovalBlocked(
  plan: AgentPlan,
  error: import("./sub-workflow-binding").PlanApprovalBlockedError
): Promise<void> {
  try {
    const [{ getRuntimeTranslator }, { planApprovalBlockedMessage }] = await Promise.all([
      import("@/lib/i18n/runtime-translator"),
      import("./sub-workflow-binding"),
    ])
    const t = await getRuntimeTranslator("plan.approvalBlocked")
    const { key, values } = planApprovalBlockedMessage(error)
    await centerNotify(
      {
        source: "session",
        level: "error",
        title: t("notificationTitle", { title: plan.title }),
        body: t(key, values),
        href: `/?session=${plan.sessionId}`,
        dedupeKey: `plan-approval-blocked:${plan.id}:${error.stepId}`,
        groupKey: plan.sessionId,
        directed: true,
        icon: "ListChecks",
        sourceRef: { kind: "plan", id: plan.id },
      },
      plan
    )
  } catch {
    // Center unavailable (headless / web) — the dock still shows the plan.
  }
}

/** One-line headline per halt cause for the (English, runtime) notification copy. */
const HALT_HEADLINE: Record<PlanStepHalt["cause"], string> = {
  dispatch_failed: "could not start",
  turn_failed: "failed",
  not_started: "never started",
  silent: "stalled",
  unrecorded: "ended without finishing",
  interrupted: "was interrupted",
}

/**
 * An in-session plan halted on a step (`PlanRuntime.failInSessionStep`). The
 * plan is paused waiting for the user's retry / skip / mark-done / cancel,
 * which only the tracker card in the conversation can dispatch — so this row
 * is directed and deep-links to the session rather than carrying actions.
 * Deduped per halt, so a retried step that fails again notifies again.
 */
export async function notifyPlanStepHalted(
  plan: AgentPlan,
  step: Pick<PlanStep, "title"> | undefined,
  halt: PlanStepHalt
): Promise<void> {
  try {
    const subject = step ? `step "${step.title}"` : "the plan run"
    await centerNotify(
      {
        source: "session",
        level: "error",
        title: `Plan ${subject} ${HALT_HEADLINE[halt.cause]}: ${plan.title}`,
        body: halt.detail,
        href: `/?session=${plan.sessionId}`,
        dedupeKey: `plan-halt:${plan.id}:${halt.at}`,
        groupKey: plan.sessionId,
        directed: true,
        icon: "ListChecks",
        sourceRef: { kind: "plan", id: plan.id },
      },
      plan
    )
  } catch {
    // Best-effort: the tracker card in the conversation shows the halt.
  }
}

/**
 * A plan reached a terminal status. Ambient (no badge): the user did not ask
 * for this, it is progress reporting — the same posture the scheduler and team
 * runtimes take for their own completions.
 */
export async function notifyPlanTerminal(plan: AgentPlan, status: PlanStatus): Promise<void> {
  const copy = TERMINAL_COPY[status]
  if (!copy) return
  try {
    await centerNotify(
      {
        source: "session",
        level: copy.level,
        title: `Plan ${copy.verb}: ${plan.title}`,
        body: `${plan.completedSteps}/${plan.totalSteps} steps`,
        href: `/?session=${plan.sessionId}`,
        dedupeKey: `plan-exit:${plan.id}`,
        groupKey: plan.sessionId,
        icon: "ListChecks",
        sourceRef: { kind: "plan", id: plan.id },
      },
      plan
    )
  } catch {
    // Best-effort.
  }
}

/**
 * Install the notification-action handler for the Approve / Reject buttons.
 * Mounted once at boot (`PlanNotificationInitializer`); returns the
 * unregister function. Without it the actions render and do nothing — the
 * exact built-but-dormant shape this subsystem already paid for once.
 */
export function installPlanNotificationActions(): () => void {
  return registerNotificationCommand(PLAN_RESPOND_COMMAND, async (ctx) => {
    const planId = ctx.args?.planId
    const decision = ctx.args?.decision
    const feedback =
      typeof ctx.args?.feedback === "string" && ctx.args.feedback.trim()
        ? ctx.args.feedback.trim()
        : undefined
    const resumeMode =
      ctx.args?.resumeMode === "acceptEdits" ||
      ctx.args?.resumeMode === "default" ||
      ctx.args?.resumeMode === "auto"
        ? ctx.args.resumeMode
        : undefined
    if (typeof planId !== "string") return
    if (decision !== "approve" && decision !== "reject" && decision !== "keep_planning") return
    const { getPlanRuntime } = await import("./runtime")
    const runtime = getPlanRuntime()
    if (decision === "keep_planning") {
      if (feedback) await runtime.keepPlanning(planId, feedback)
      else await runtime.keepPlanning(planId)
      return
    }
    if (decision === "reject") {
      if (feedback) await runtime.rejectPlan(planId, feedback)
      else await runtime.rejectPlan(planId)
      return
    }
    let approved: AgentPlan | null
    try {
      approved = await runtime.approvePlan(planId)
    } catch (error) {
      // The notification-center dispatcher only logs a throw, so a refused
      // approval would vanish behind a button that did nothing.
      const { PlanApprovalBlockedError } = await import("./sub-workflow-binding")
      if (!(error instanceof PlanApprovalBlockedError)) throw error
      const plan = await runtime.getPlan(planId)
      if (plan) await notifyPlanApprovalBlocked(plan, error)
      // Return false so notification surfaces (incl. Feishu cards) know the
      // approval did NOT succeed and must not settle as "approved".
      return false
    }
    if (approved?.sessionId && resumeMode) {
      try {
        const { updateSession } = await import("@/lib/db/sessions")
        await updateSession(approved.sessionId, { permissionMode: resumeMode })
      } catch {
        // Session persistence is best-effort when running in unit tests without Dexie.
      }
    }
    // Orchestrated plans can start headlessly from here; an in-session plan is
    // handed to the chat surface that owns its visible turns (same split as
    // the run-control `approve` command). Its first step is armed on the step
    // watchdog, so if no surface sends it the plan halts `not_started` with a
    // retry on the tracker card instead of sitting `executing` forever.
    const started = await runtime.startPlan(planId)
    if (started?.strategy === "orchestrated") {
      const { buildPlanRepairClient } = await import("./repair-client")
      const client = await buildPlanRepairClient(approved, "notification-plan-repair")
      void runtime.runPlan(planId, { ...(client ? { client } : {}) })
    }
  })
}
