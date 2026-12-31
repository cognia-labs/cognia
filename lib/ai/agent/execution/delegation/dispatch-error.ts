/**
 * Structured error envelopes for `dispatch_agent` runs.
 *
 * One place maps every failure a dispatched subagent can hit — provider errors,
 * sidecar death, aborts, nesting-guard refusals — onto the shared
 * `PluginDispatchErrorEnvelope`, reusing the provider taxonomy from
 * `@cognia/provider-routing/error-classifier` (NOT a third classification).
 *
 * Pure and Dexie-free so both hosts (renderer + CLI) can import it.
 */

import {
  classifyProviderErrorInfo,
  isTransientErrorClass,
} from "@cognia/provider-routing/error-classifier"
import { isPluginInterceptorRefusal } from "@cognia/agent-config-types/plugin-interception"
import type {
  PluginDispatchErrorEnvelope,
  PluginSubagentDispatchRejection,
  PluginSubagentDispatchResult,
} from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"
import type { ChildRunOutcome, SubagentDispatchResultWithPause } from "@/types/execution/child-run"

/**
 * Duck-typed `RunAndCaptureError.code` — read structurally so this module never
 * imports `run-and-capture` (which drags the IPC graph into the CLI bundle).
 */
function runAndCaptureCode(err: unknown): string | undefined {
  if (err instanceof Error && "code" in err) {
    const code = (err as { code?: unknown }).code
    if (typeof code === "string") return code
  }
  return undefined
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Map a thrown dispatch error onto the structured envelope. */
export function toDispatchErrorEnvelope(
  err: unknown,
  opts: { aborted?: boolean; partialText?: string } = {}
): PluginDispatchErrorEnvelope {
  const message = messageOf(err)
  const partial = opts.partialText ? { partialText: opts.partialText } : {}
  const code = runAndCaptureCode(err)
  if (opts.aborted || code === "aborted") {
    return { code: "aborted", retryable: false, message, ...partial }
  }
  // The run tree's ledger refused or stopped the child (read structurally so
  // this module stays Dexie-free). Retrying cannot buy more budget.
  if (err instanceof Error && err.name === "RunBudgetError") {
    return { ...envelopeForBudgetExhausted(message), ...partial }
  }
  if (isPluginInterceptorRefusal(err)) {
    return { code: "rejection-policy", retryable: false, message, ...partial }
  }
  if (code === "sidecar_exited") {
    // The Rust supervisor respawns the sidecar; one retry is worthwhile.
    return { code: "sidecar-exited", retryable: true, message, ...partial }
  }
  const info = classifyProviderErrorInfo(message)
  return {
    code: info.errorClass,
    retryable: isTransientErrorClass(info.errorClass),
    message,
    ...partial,
    ...(info.retryAfterMs !== undefined ? { retryAfterMs: info.retryAfterMs } : {}),
  }
}

/** Envelope for a nesting-guard refusal (cycle / max-depth / policy). */
export function envelopeForRejection(
  rejection: PluginSubagentDispatchRejection
): PluginDispatchErrorEnvelope {
  const code =
    rejection.reason === "cycle"
      ? "rejection-cycle"
      : rejection.reason === "policy"
        ? "rejection-policy"
        : "rejection-max-depth"
  return { code, retryable: false, message: rejection.message }
}

/** Envelope for the subtree token-budget refusal. */
export function envelopeForBudgetExhausted(message: string): PluginDispatchErrorEnvelope {
  return { code: "budget-exhausted", retryable: false, message }
}

/** Keep SDK budget stops out of the success/retry paths in both dispatch hosts. */
export function normalizeDispatchBudgetResult(
  result: PluginSubagentDispatchResult
): PluginSubagentDispatchResult {
  if (result.finishReason !== "error_max_turns" && result.finishReason !== "error_max_budget_usd")
    return result

  const message = `Task/research incomplete: execution budget exhausted (${result.finishReason}). Findings are partial; remaining work is unverified.`
  const continuation = result.runId
    ? `Continue with dispatch_agent({resume:${JSON.stringify(result.runId)}, prompt:"Continue the unfinished work from the recorded findings."}).`
    : "Continue by dispatching the same agent with the original task and these partial findings."
  const text = [result.text, `[${message} ${continuation}]`].filter(Boolean).join("\n\n")
  return {
    ...result,
    text,
    finishReason: "error",
    errorEnvelope: {
      ...envelopeForBudgetExhausted(message),
      partialText: text,
    },
  }
}

/**
 * Model-facing rendering of a dispatch outcome (Claude Code v2.1.199
 * semantics): a run that streamed text before dying returns that partial
 * output plus an explicit cut-off note; a text-less failure is a hard
 * "terminated early" error. Success / rejection / cancellation keep the
 * pre-envelope formatting. Model-facing strings live in .ts — the i18n rule
 * applies to user-facing .tsx surfaces, not tool results.
 */
export function renderDispatchOutcomeForModel(
  label: string,
  r: SubagentDispatchResultWithPause
): string {
  r = normalizeDispatchBudgetResult(r)
  if (r.rejection) return `[${label}] ${r.text}`
  if (r.finishReason === "cancelled") return `[${label}] cancelled.`
  if (r.finishReason === "waiting") {
    const pause = r.taskPause
    const details = [
      `reason=${pause?.reason ?? "input-required"}`,
      ...(pause?.taskId ? [`taskId=${pause.taskId}`] : []),
      ...(pause?.contextId ? [`contextId=${pause.contextId}`] : []),
      ...(r.runId ? [`runId=${r.runId}`] : []),
    ].join(", ")
    const body = r.text || pause?.message || "Awaiting user action."
    return `[${label}] [WAITING (${details}) — task has NOT completed]\n${body}`
  }
  const envelope = r.errorEnvelope
  if (envelope?.code === "budget-exhausted") return `[${label}]\n${r.text}`
  if (r.finishReason === "error" && envelope) {
    if (envelope.partialText) {
      return `[${label}]\n${envelope.partialText}\n\n[Subagent was cut off by an error and did not finish: ${envelope.message}]`
    }
    return `[${label}] Subagent terminated early due to ${envelope.message}`
  }
  const deliverables = r.deliverables
  if (deliverables && deliverables.length > 0) {
    const manifestLines = deliverables.map(
      (item) =>
        `- assetId:${item.assetId} | ${item.filename} (${item.mediaType}, ${item.byteSize} B, sha256:${item.sha256.slice(0, 12)}, permission:${item.permission})`
    )
    return [
      `[${label}]\n${r.text}`,
      `[Deliverables]\n${manifestLines.join("\n")}\nCall deliver_file({assetId:"..."}) to deliver any selected file to the user.`,
    ].join("\n\n")
  }
  return `[${label}]\n${r.text}`
}

/**
 * A dispatch result as its child run's outcome (ADR-0252 §3): cancelled,
 * failed (an error envelope, a rejection or an error finish) or completed.
 * The text stays with the result; the run journal never sees it.
 */
export function dispatchResultOutcome(result: SubagentDispatchResultWithPause): ChildRunOutcome {
  const usage = result.usage ? { usage: result.usage } : {}
  const deliverables =
    result.deliverables && result.deliverables.length > 0
      ? { deliverables: result.deliverables }
      : {}
  if (result.finishReason === "cancelled") {
    return { status: "cancelled", error: result.text, ...usage }
  }
  if (result.finishReason === "waiting") {
    return {
      status: "waiting",
      text: result.text,
      ...(result.taskPause ? { waiting: result.taskPause } : {}),
    }
  }
  if (result.errorEnvelope || result.rejection || result.finishReason === "error") {
    return { status: "failed", error: result.errorEnvelope?.message ?? result.text, ...usage }
  }
  return { status: "completed", text: result.text, ...usage, ...deliverables }
}
