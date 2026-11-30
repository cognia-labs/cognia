/**
 * The Agent Team PR feedback's reviewer: the internal review a teammate's
 * pull request gets, run through the team's dispatch via the run context
 * resolved from the binding's runId. Fail-closed: any miss returns null and
 * the loop stays inert. The repository and client the loop reads come from
 * `lib/github/repository-access.ts`.
 */

import { hasNoLeakingPii, redactText } from "@cognia/redact"
import { getTeamRunContext } from "@/lib/squads/team-run-context"
import { dispatchStructured } from "@/lib/squads/teammate/structured-dispatch"
import { teamPromptContext } from "@/lib/squads/team-prompts"
import {
  buildReviewerPrompt,
  resolveReviewerSystemPrompt,
  reviewerVerdictSchema,
  type RunReview,
} from "./reviewer"

export interface RunPrReviewDeps {
  getCtx: typeof getTeamRunContext
  dispatch: typeof dispatchStructured
}

/** The internal reviewer, run through the team's dispatch (resolved by runId). */
export function createRunPrReview(
  deps: RunPrReviewDeps = { getCtx: getTeamRunContext, dispatch: dispatchStructured }
): RunReview {
  return async (binding, obs) => {
    const ctx = deps.getCtx(binding.runId)
    if (!ctx) return null
    try {
      // PII gate: the reviewer prompt embeds the PR title (user-derived — for
      // auto-published PRs it is the task description). Redact before it reaches
      // the model, mirroring the `PrReactionEngine.sendOnce` invariant so no
      // locally-derived PR text leaks to the LLM ungated.
      // Both prompts resolve per review pass (ADR-0236), in the team's project.
      const promptContext = teamPromptContext(ctx.team)
      const prompt = await buildReviewerPrompt(obs, promptContext)
      const safePrompt = hasNoLeakingPii(prompt) ? prompt : redactText(prompt).redacted
      const systemPrompt = await resolveReviewerSystemPrompt(promptContext)
      const res = await deps.dispatch(
        ctx,
        {
          taskId: `pr-review:${binding.taskId}`,
          prompt: safePrompt,
          systemPrompt,
        },
        reviewerVerdictSchema,
        { maxAttempts: 2 }
      )
      return res.value
    } catch {
      return null
    }
  }
}
