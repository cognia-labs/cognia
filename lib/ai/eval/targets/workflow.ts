/**
 * Visual Workflow eval target — drives a workflow run for a case and assembles
 * the captured trajectory into an {@link EvalSample}.
 *
 * The case's `inputVars` become the workflow trigger payload (falling back to
 * `{ input }`). Like the team target, a workflow run spans node executions, so
 * a run-scoped `traceId` is threaded in and spans are read back by trace. The
 * final workflow output (stringified) is the sample output. DI for testing;
 * real wiring lives in `workflow-default-deps.ts`.
 */

import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import type { EvalCase, EvalSample } from "@cognia/plugin-contract/types/eval/eval"
import { missingToolTrace, type EvalTarget } from "@cognia/eval-core"
import { assembleSampleFromSpans, personalEvalSampleForRun } from "./chat"
import { createEvalDeadline } from "./deadline"
import { newEvalTraceId } from "./span-scope"

export interface WorkflowTargetConfig {
  label: string
  workflowId: string
  versionId?: string
  timeoutMs?: number
}

export interface WorkflowTargetDeps {
  runWorkflow(input: {
    workflowId: string
    versionId?: string
    payload: Record<string, unknown>
    traceId: string
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<{ runId: string; status: string; output?: unknown; error?: string; traceId: string }>
  fetchSpansByTrace(traceId: string): Promise<AgentTraceSpan[]>
}

function outputToText(output: unknown): string {
  if (output === undefined || output === null) return ""
  return typeof output === "string" ? output : JSON.stringify(output)
}

export function createWorkflowTarget(
  config: WorkflowTargetConfig,
  deps: WorkflowTargetDeps
): EvalTarget {
  return {
    label: config.label,
    async run(evalCase: EvalCase, signal?: AbortSignal): Promise<EvalSample> {
      if (evalCase.contentParts?.some((part) => part.type === "asset"))
        return {
          ...assembleSampleFromSpans([], { output: "" }),
          executionStatus: "blocked",
          error: "Workflow evaluation does not support asset content",
        }
      const traceId = newEvalTraceId()
      const payload =
        evalCase.inputVars && Object.keys(evalCase.inputVars).length > 0
          ? evalCase.inputVars
          : { input: evalCase.input }
      const deadline = createEvalDeadline(signal, config.timeoutMs)
      const started = Date.now()
      let output = ""
      let spans: AgentTraceSpan[] = []
      let collectionStart: number | undefined
      let status: NonNullable<EvalSample["executionStatus"]>
      let error: string | undefined
      try {
        try {
          const result = await deadline.run(() =>
            deps.runWorkflow({
              workflowId: config.workflowId,
              ...(config.versionId ? { versionId: config.versionId } : {}),
              payload,
              traceId,
              ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
              signal: deadline.signal,
            })
          )
          output = outputToText(result.output)
          switch (result.status) {
            case "succeeded":
            case "completed":
              status = "completed"
              break
            case "waiting":
            case "blocked":
              status = "blocked"
              break
            case "running":
            case "interrupted":
              status = "interrupted"
              break
            case "cancelled":
              status = "cancelled"
              break
            case "timed_out":
              status = "timed_out"
              break
            default:
              status = "failed"
          }
          if (status !== "completed") error = result.error ?? "Workflow evaluation " + result.status
        } finally {
          // Rejected executions can have settled spend. Collection shares the same deadline.
          if (!deadline.signal.aborted) {
            collectionStart = Date.now()
            spans = await deadline.run(() => deps.fetchSpansByTrace(traceId))
          }
        }
      } catch (caught) {
        status =
          deadline.signal.reason?.name === "TimeoutError"
            ? "timed_out"
            : deadline.signal.aborted
              ? "cancelled"
              : "failed"
        error = caught instanceof Error ? caught.message : String(caught)
      } finally {
        deadline.dispose()
      }
      const finished = Date.now()
      const elapsed = Math.max(0, (collectionStart ?? finished) - started)
      const sample = assembleSampleFromSpans(spans, {
        output,
        degraded: false,
        wallTimeMs: elapsed,
      })
      if (
        status !== "completed" &&
        sample.metricAvailability &&
        sample.metricAvailability.cost !== "unavailable"
      ) {
        sample.metricAvailability.cost = "partial"
      }
      if (status === "completed" && missingToolTrace(sample, evalCase)) {
        return {
          ...sample,
          output: "",
          evidenceWithheld: true,
          executionStatus: "failed",
          error: "Tool trace unavailable",
          traceCollectionMs: Math.max(0, finished - (collectionStart ?? finished)),
        }
      }
      return personalEvalSampleForRun(
        {
          ...sample,
          executionStatus: status,
          ...(error ? { error } : {}),
          ...(collectionStart !== undefined
            ? { traceCollectionMs: Math.max(0, finished - collectionStart) }
            : {}),
        },
        undefined,
        spans.map((span) => ({ sessionId: span.sessionId, runId: span.runId }))
      )
    },
  }
}
