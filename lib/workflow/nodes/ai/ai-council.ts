/**
 * `ai.council` typeVersion 1 — multi-model consensus node. Fans the node's
 * prompt out to several councillor models (by routing alias) in parallel, then
 * a synthesizer model merges them into one answer with a confidence rating.
 *
 * Logic lives in `lib/ai/council/run-council` (shared with the `/council`
 * slash command) so it is independently testable; this node only adapts the
 * workflow `StepExecutionContext` to it: the node's PII gate mode becomes the
 * council's egress gate (the prompt, every councillor's role prompt and the
 * synthesis guidance pass it), emit
 * the synthesized report to the run stream, and surface the structured result
 * as the node output.
 */

import type { StepExecutionContext, StepExecutionResult } from "@/types/workflow/visual"
import type { PiiGateMode } from "./pii-gate"
import { guardWorkflowEgress } from "@/lib/workflow/runtime/egress-guard"
import {
  runCouncil,
  defaultCouncilRunPrompt,
  type CouncilEgressGate,
  type CouncillorSpec,
  type RunCouncilDeps,
} from "@/lib/ai/council/run-council"

export interface AiCouncilParams {
  prompt?: string
  councillors?: CouncillorSpec[]
  synthesizerAlias?: string
  synthesisInstructions?: string
  timeoutMs?: number
  executionMode?: "parallel" | "serial"
  maxConcurrency?: number
  piiGate?: PiiGateMode
}

/**
 * Build production deps lazily (routing engine). Injectable for tests. Every
 * councillor and synthesizer attempt is ledgered as this step's work on
 * `agentsWorkflows` (ADR-0188 D27).
 */
export async function defaultAiCouncilDeps(ctx: StepExecutionContext): Promise<RunCouncilDeps> {
  const { workflowNodeLedger } = await import("./ai-prompt-routed")
  const { workflowExecutionRunId } = await import("@/lib/execution/workflow-bridge")
  return {
    runPrompt: await defaultCouncilRunPrompt(
      workflowNodeLedger(ctx),
      workflowExecutionRunId(ctx.runId)
    ),
  }
}

export async function executeAiCouncil(
  ctx: StepExecutionContext,
  depsFactory: (ctx: StepExecutionContext) => Promise<RunCouncilDeps> = defaultAiCouncilDeps
): Promise<StepExecutionResult> {
  const params = ctx.params as AiCouncilParams
  const councillors = (params.councillors ?? []).filter(
    (c): c is CouncillorSpec =>
      !!c && typeof c.modelAlias === "string" && typeof c.name === "string"
  )
  if (councillors.length === 0) {
    throw nonRetryable("ai.council: at least one councillor { name, modelAlias } is required")
  }
  if (!params.synthesizerAlias) {
    throw nonRetryable("ai.council: a synthesizerAlias is required")
  }

  if (!(params.prompt ?? "").trim()) {
    throw nonRetryable("ai.council: a non-empty prompt is required")
  }
  // The node's gate mode governs every text the council is given (X13): the
  // prompt, the councillors' role prompts and the synthesis guidance.
  // "block" fails the step on any of them, before any dependency is built.
  const gate: CouncilEgressGate = (value) => {
    const guarded = guardWorkflowEgress({
      securityContext: ctx.securityContext,
      sink: "model",
      requestedMode: params.piiGate,
      value,
    })
    return { value: guarded.value, redacted: guarded.redacted }
  }
  const outbound = gate({
    prompt: params.prompt ?? "",
    roles: councillors.map((spec) => spec.systemPrompt ?? ""),
    synthesisInstructions: params.synthesisInstructions ?? "",
  })

  const deps = await depsFactory(ctx)
  const depsWithLog: RunCouncilDeps = {
    ...deps,
    // runCouncil gates again under the same mode; redaction is idempotent.
    gate,
    log: (level, message) => ctx.log(level, message),
  }

  const { piiRedacted, ...result } = await runCouncil(
    {
      prompt: outbound.value.prompt,
      councillors: councillors.map((spec, index) => ({
        ...spec,
        systemPrompt: outbound.value.roles[index] || undefined,
      })),
      synthesizerAlias: params.synthesizerAlias,
      ...(outbound.value.synthesisInstructions
        ? { synthesisInstructions: outbound.value.synthesisInstructions }
        : {}),
      timeoutMs: params.timeoutMs,
      executionMode: params.executionMode,
      maxConcurrency: params.maxConcurrency,
      // A cancelled step starts no further councillor and no synthesis.
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    },
    depsWithLog
  )

  // Surface the synthesized report in the run stream (one shot — the synthesis
  // itself is not delta-streamed).
  ctx.emitStream?.(result.markdown)

  return {
    output: {
      ...result,
      ...(outbound.redacted || piiRedacted ? { piiRedacted: true } : {}),
    },
  }
}

function nonRetryable(message: string): Error {
  const err = new Error(message) as Error & { retryable: boolean }
  err.retryable = false
  return err
}
