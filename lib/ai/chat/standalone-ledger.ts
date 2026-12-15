import type { CallAttemptResultEvent, RouterFusionLedgerStamp } from "@cognia/agent-config-types"
import type { LanguageModelUsage } from "ai"

import { isRetryableFinishReason } from "@/lib/ai/finish-reason-retry"
import { AI_SDK_USAGE_SEMANTICS } from "@/lib/router-fusion/gate/utility-ledger"
import {
  handleRouterFusionSidecarFrame,
  type ChatEventsIo,
} from "@/lib/router-fusion/gate/chat-events"
import { RouterFusionRefusalError } from "@/lib/router-fusion/gate/faults"

type Answer = Parameters<NonNullable<ChatEventsIo["decide"]>>[2]
type Outcome = Omit<
  CallAttemptResultEvent,
  "sessionId" | "runId" | "logicalStepId" | "attemptId" | "type"
>

/** The renderer owns this chat run. Answer its normal call frames locally,
 * without a sidecar round trip or opening a second (utility) run. */
export function createStandaloneLedger(sessionId: string, stamp: RouterFusionLedgerStamp) {
  const { runId, deploymentId } = stamp
  let bypassed = false
  let active: { attemptId: string; logicalStepId: string } | undefined

  async function report(outcome: Outcome) {
    if (!active) return
    const attempt = active
    active = undefined
    await handleRouterFusionSidecarFrame({
      type: "call_attempt_result",
      sessionId,
      runId,
      ...attempt,
      ...outcome,
    })
  }

  return {
    async reserve(
      step: number,
      estimatedInputTokens: number,
      maxOutputTokens: number | undefined,
      signal: AbortSignal
    ) {
      if (bypassed) return
      const logicalStepId = "leg:" + (step + 1)
      const reply: { answer?: Answer } = {}
      await handleRouterFusionSidecarFrame(
        {
          type: "call_reserve_request",
          sessionId,
          runId,
          deploymentId,
          logicalStepId,
          requestId: globalThis.crypto.randomUUID(),
          estimatedInputTokens,
          maxOutputTokens,
        },
        {
          decide: async (_session, _request, answer) => {
            reply.answer = answer
          },
        }
      )
      const answer = reply.answer
      if (answer?.decision === "bypass") {
        bypassed = true
        return
      }
      if (answer?.decision === "refused")
        throw new RouterFusionRefusalError(
          answer.code,
          answer.message ?? "Router + Fusion refused this call."
        )
      if (!answer?.attemptId) throw new Error("No standalone call reservation received.")
      active = { attemptId: answer.attemptId, logicalStepId }
      if (signal.aborted) {
        await report({ status: "failed", errorClass: "not_sent", providerRequestId: null })
        signal.throwIfAborted()
      }
    },
    notSent: () => report({ status: "failed", errorClass: "not_sent", providerRequestId: null }),
    async onStepEnd({
      usage,
      response,
      finishReason,
    }: {
      usage: LanguageModelUsage
      response: { id: string }
      finishReason: string
    }) {
      const { inputTokens, outputTokens, inputTokenDetails, outputTokenDetails } = usage
      const providerRequestId = response.id
      if (inputTokens === undefined || outputTokens === undefined) {
        return report({ status: "unknown", providerRequestId, reason: "no_usage" })
      }
      return report({
        status: isRetryableFinishReason(finishReason) ? "failed" : "succeeded",
        providerRequestId,
        usage: {
          inputTokens,
          outputTokens,
          cacheReadTokens: inputTokenDetails.cacheReadTokens,
          cacheWriteTokens: inputTokenDetails.cacheWriteTokens,
          reasoningTokens: outputTokenDetails.reasoningTokens,
        },
        semantics: AI_SDK_USAGE_SEMANTICS,
      })
    },
    async fail(aborted: boolean, httpStatus?: number) {
      const errorClass = aborted
        ? "cancelled"
        : httpStatus === 429
          ? "rate_limited"
          : httpStatus === 401 || httpStatus === 403
            ? "auth"
            : httpStatus && httpStatus >= 500
              ? "server_error"
              : httpStatus && httpStatus >= 400
                ? "invalid_request"
                : undefined
      await report({
        status: !errorClass || aborted ? "unknown" : "failed",
        errorClass,
        providerRequestId: null,
      })
    },
  }
}
