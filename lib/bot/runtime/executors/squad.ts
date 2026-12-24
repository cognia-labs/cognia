/**
 * Run a Squad.
 *
 * Through the shared `startSquadRun` primitive, with `origin: "bot"` and a
 * plan-approval delegate wired to the Bot's own `step.waitForApproval`.
 *
 * The delegate matters. Without one, a headless origin fails a plan gate fast
 * on the premise that there is nobody to ask, which is right for a bare 3am
 * script and wrong here: a Bot run parks on a run interrupt that reaches the
 * same decision surface every other approval does. Supplying the delegate is
 * the proof that a channel exists.
 */

import type { WorkflowTriggeredFrom } from "@cognia/plugin-contract/types/workflow/visual"
import type { BotApprovalDecisionV1, BotStepApiV1 } from "@cognia/plugin-contract/types/bot/run"
import type { AgentPermissionCeiling } from "@cognia/plugin-contract/types/agent/permission-ceiling"
import type { ExecutionRunStatus } from "@cognia/plugin-contract/types/execution/run"
import type { ApprovalDecision } from "@/lib/runtime/approval-bus"
import { peerRequestBriefOf } from "@/lib/bot/peer/prompt"
import { botPermissionCeiling } from "@/lib/bot/policy/ceilings"

import { BotRunCancelledError, BotRunParkedError, BOT_PARK_INTERVAL_MS } from "../step"
import { botTriggeredFrom } from "./workflow"
import { BotExecutorUnavailableError, type BotExecutorContext, type BotExecutorFn } from "./types"

/**
 * The shape a Bot needs from the shared Squad primitive. Structural rather
 * than an import of `StartSquadRunInput`, so a test can inject a fake without
 * pulling the orchestration graph into its module tree.
 */
export interface SquadStartInput {
  squadId: string
  goal: string
  origin: string
  triggeredFrom: WorkflowTriggeredFrom
  /**
   * The run id to launch under.
   *
   * Supplied, never minted. `startSquadRun` is idempotent per `runId`, so a Bot
   * that omits it gets a fresh id on every re-entry and the primitive answers
   * `already_running` against the run the previous attempt started. A Bot run is
   * re-entered from the top by design, so that is not an edge case.
   */
  runId?: string
  /** The Bot run the Squad runs under (its run budget and authority parent). */
  authorityParentRunId?: string
  characterId?: string
  permissionCeiling?: AgentPermissionCeiling
  requirePlanApprovalFloor?: boolean
  planApprovalDelegate?: (request: {
    planText: string
    revision: number
    riskReason?: string
  }) => Promise<ApprovalDecision>
}

export interface SquadExecutorDeps {
  start?: (input: SquadStartInput) => Promise<{
    started: boolean
    runId?: string
    reason?: string
    /** True when `runId` was already launched and this call was a replay. */
    duplicate?: boolean
  }>
  /**
   * A step API whose waits BLOCK rather than park.
   *
   * `startSquadRun` invokes `planApprovalDelegate` from a fire-and-forget
   * lifecycle, so by the time a plan needs approving this executor has already
   * returned and its delivery is parked. A park thrown from there would unwind
   * into a detached promise and be lost, taking the approval with it.
   */
  blockingStep?: (ctx: BotExecutorContext) => BotStepApiV1
  /**
   * The status of the Squad run this Bot dispatched, or `undefined` while the
   * Squad has not journalled itself yet.
   *
   * The Bot run's lifetime is the Squad's, not the dispatch's. `startSquadRun`
   * returns as soon as the run id is reserved, so settling here would mark the
   * card complete while the Squad was still working, and the plan-approval
   * delegate would then be asking a question on a run the journal had closed.
   * The status, not a "has it settled" flag, because HOW it settled is the Bot
   * run's own outcome: a failed or cancelled Squad is not a finished Bot.
   */
  squadRunStatus?: (
    squadRunId: string
  ) => Promise<ExecutionRunStatus | undefined> | ExecutionRunStatus | undefined
  now?: () => number
}

/**
 * The Squad plan gate's answer for a Bot approval decision.
 *
 * Only `approved` approves. `denied`, `expired` and `cancelled` all reject:
 * nobody saying yes in time is not a quiet approval.
 */
export function squadPlanDecision(decision: BotApprovalDecisionV1): ApprovalDecision {
  return { outcome: decision.outcome === "approved" ? "approve" : "reject" }
}

/**
 * The objective a Squad is handed.
 *
 * The event is described, never inlined as instructions: its payload is
 * whoever opened the pull request or sent the message, and a Squad that reads
 * it as its own objective is a Squad taking orders from a stranger.
 */
export function squadObjective(ctx: BotExecutorContext): string {
  const prompt = typeof ctx.config.objective === "string" ? ctx.config.objective.trim() : ""
  // A request from another Bot or Squad is work someone allowed it to ask for,
  // and it arrives framed as that peer's words.
  const request = peerRequestBriefOf(ctx.event)
  if (request) return prompt ? `${prompt}\n\n${request}` : request
  if (prompt) return prompt
  const resource = ctx.event.resource
  return resource
    ? `Handle ${ctx.event.type} on ${resource.kind} ${resource.id}${resource.scope ? ` in ${resource.scope}` : ""}`
    : `Handle ${ctx.event.type}`
}

export function createSquadBotExecutor(deps: SquadExecutorDeps = {}): BotExecutorFn {
  return async (ctx) => {
    const squadId = ctx.definition.team
    if (!squadId) {
      throw new BotExecutorUnavailableError(
        "squad",
        `Bot "${ctx.definition.id}" declares executor "squad" without a team id`
      )
    }

    const blockingStep =
      deps.blockingStep ??
      ((context: BotExecutorContext) => {
        // Built lazily: the module graph for the step API is not worth loading
        // for a Squad whose plan gate never fires.
        let api: BotStepApiV1 | undefined
        const resolve = async () => {
          if (api) return api
          const { createBotStepApi } = await import("../step")
          api = createBotStepApi({
            runId: context.runId,
            signal: context.signal,
            deps: { waitMode: "block" },
          })
          return api
        }
        return {
          run: async (name, fn) => (await resolve()).run(name, fn),
          waitForApproval: async (name, request) =>
            (await resolve()).waitForApproval(name, request),
          waitForEvent: async (name, waitInput) => (await resolve()).waitForEvent(name, waitInput),
        } satisfies BotStepApiV1
      })

    const readSquadStatus =
      deps.squadRunStatus ??
      (async (squadRunId: string) => {
        const [{ agentTeamExecutionRunId }, { getDb }] = await Promise.all([
          import("@/lib/execution/agent-team-bridge"),
          import("@/lib/db/schema"),
        ])
        return (await getDb().executionRuns.get(agentTeamExecutionRunId(squadRunId)))?.status
      })

    const start =
      deps.start ??
      (async (input) => {
        const { startSquadRun } = await import("@/lib/squads/squad/start-squad-run")
        return startSquadRun(input)
      })

    // Memoized, so a re-entry does not re-dispatch. `startSquadRun` is
    // idempotent per run id and would answer `duplicate`, but paying for the
    // round trip every twenty seconds for the life of a Squad is waste.
    const { buildSquadStartInput } = await import("@/lib/squads/squad/build-start-input")
    const result = await ctx.step.run("squad-start", () =>
      start(
        buildSquadStartInput({
          squadId,
          goal: squadObjective(ctx),
          // Derived from the delivery, so a re-entry lands on the run the
          // previous attempt started instead of forking a second one.
          runId: ctx.runId,
          // The Squad is the Bot run's work: it runs under the Bot run, so the
          // Bot's run budget bounds every model call its teammates make.
          authorityParentRunId: ctx.runId,
          surface: {
            kind: "bot",
            triggeredFrom: botTriggeredFrom(ctx),
            permissionCeiling: botPermissionCeiling(ctx.composition.selection, ctx.policy),
            ...(ctx.composition.selection.autonomy === "suggest" ||
            ctx.policy.requireApprovalForWrites
              ? { requirePlanApprovalFloor: true }
              : {}),
            ...(ctx.definition.character ? { characterId: ctx.definition.character } : {}),
            planApprovalDelegate: async (request) => {
              const decision = await blockingStep(ctx).waitForApproval("squad-plan", {
                title: `Approve the plan for ${ctx.definition.name}?`,
                // The plan text is rendered as DATA on the decision surface,
                // never folded into the title, which is the line a person skims.
                detail: { plan: request.planText, revision: request.revision },
                ...(request.riskReason ? { message: request.riskReason } : {}),
                risk: "medium",
              })
              return squadPlanDecision(decision)
            },
          },
        })
      )
    )

    if (ctx.signal.aborted) {
      const { controlSquadRun } = await import("@/lib/squads/durable/durable-control")
      await controlSquadRun({ runId: result.runId ?? ctx.runId }, "stop")
      throw new Error("Bot cancelled")
    }
    if (!result.started) {
      throw new Error(`Squad ${squadId} did not start (${result.reason ?? "unknown"})`)
    }

    // Launched under this run's id, so that is the Squad's when the primitive
    // does not echo one back.
    const squadRunId = result.runId ?? ctx.runId
    // Mapped per status, the way the workflow executor maps its child: only a
    // completed Squad completes the Bot run, so a `bot.run.completed`
    // subscriber never fires for work that failed or was stopped. No row yet
    // means the Squad has not journalled itself, which is not the same as
    // finished, so it parks like any other unfinished child.
    const status = await readSquadStatus(squadRunId)
    if (status === "cancelled") throw new BotRunCancelledError(ctx.runId)
    if (status === "failed") throw new Error(`Squad ${squadId} failed`)
    if (status !== "completed") {
      throw new BotRunParkedError(
        ctx.runId,
        "squad-settle",
        (deps.now ?? Date.now)() + BOT_PARK_INTERVAL_MS,
        `squad:${squadRunId}`
      )
    }

    return {
      summary: `Squad ${squadId} finished`,
      output: { squadRunId },
    }
  }
}

export const runSquadBot = createSquadBotExecutor()
