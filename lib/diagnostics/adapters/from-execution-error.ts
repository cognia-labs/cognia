/**
 * ADR-0090 execution-layer errors → diagnostic inputs.
 *
 * These are the four typed errors the unified execution layer throws *before*
 * spending anything, plus the `degradedReason` it reports when a turn succeeded
 * on a lesser rail than the one the user configured. The first four were
 * surfaced as bare `error.message`; the fifth was never surfaced at all, which
 * is why a silently degraded run looked identical to a normal one.
 */

import type { DiagnosticCode, DiagnosticMeta } from "@cognia/diagnostics"
import { RoutingNoCandidatesError } from "@cognia/provider-routing/provider-routing-engine"
import {
  AgentCapabilityUnsatisfiedError,
  AgentHostUnavailableError,
  type AgentExecutionServiceResult,
} from "@/lib/ai/agent/execution/agent-execution-service"
import {
  AgentCapabilityError,
  FrozenModelBindingError,
} from "@/lib/ai/agent/execution/agent-execution-handle"
import { ProviderResolutionError } from "@/lib/ai/provider-resolution-error"
import type { ChosenSkillError } from "@/lib/skills/chosen-skills"

export interface ExecutionDiagnosis {
  code: DiagnosticCode
  message?: string
  meta: DiagnosticMeta
}

type DegradedReason = NonNullable<AgentExecutionServiceResult["degradedReason"]>

const DEGRADED_TO_CODE: Readonly<Record<DegradedReason, DiagnosticCode>> = {
  "sidecar-unavailable": "sidecarUnreachable",
  "host-unavailable": "hostUnavailable",
  "legacy-completion-fallback": "degradedFallback",
  "external-agent-unavailable": "agentUnavailable",
}

/**
 * Diagnose a thrown execution error. Returns `null` for anything that isn't one
 * of the layer's own typed errors, so the caller keeps looking.
 */
export function diagnoseExecutionError(err: unknown): ExecutionDiagnosis | null {
  if (err instanceof AgentCapabilityUnsatisfiedError) {
    return {
      code: "capabilityUnsatisfied",
      message: err.message,
      meta: { extra: { missing: err.missing.join(", ") } },
    }
  }
  if (err instanceof AgentCapabilityError) {
    return {
      code: "capabilityUnsatisfied",
      message: err.message,
      meta: { extra: { capability: err.capability } },
    }
  }
  if (err instanceof AgentHostUnavailableError) {
    return { code: "hostUnavailable", message: err.message, meta: {} }
  }
  if (err instanceof FrozenModelBindingError) {
    return { code: "frozenModelBinding", message: err.message, meta: {} }
  }
  // Not the execution layer's own, but thrown at the same point — before any
  // spend — and just as structured. A model nobody chose is `modelRequired`.
  // Missing key, disabled provider and "none set up" all have one remedy, the
  // provider settings, which is exactly what `providerMisconfigured` offers.
  if (err instanceof ProviderResolutionError) {
    return {
      code: err.nextAction === "select_default_model" ? "modelRequired" : "providerMisconfigured",
      message: err.message,
      meta: {
        ...(err.providerId ? { providerId: err.providerId } : {}),
        ...(err.code ? { extra: { resolutionCode: err.code } } : {}),
      },
    }
  }
  // No message: it is English and lists reason codes. The code's own localized
  // text names the remedy, and a report keeps the alias and the reasons.
  if (err instanceof RoutingNoCandidatesError) {
    const rejected = err.rejected.map(({ reasonCode, count }) => `${reasonCode}: ${count}`)
    // Something could serve it, and Auto would not bill a key for it.
    const keepsPlan = err.rejected.some(({ reasonCode }) => reasonCode === "keeps-plan")
    return {
      code: keepsPlan ? "autoKeepsPlan" : "routingNoCandidates",
      meta: { extra: { alias: err.alias, rejected: rejected.join(", ") } },
    }
  }
  // By code: the class would bring the built-in skill catalog along. Only the
  // names are shown, since the sentence that says why each was refused is
  // English; it stays in the report.
  if (isChosenSkillError(err)) {
    return {
      code: "skillUnavailable",
      message: err.skills.map(({ name, id }) => name ?? id).join(", "),
      meta: {
        extra: { skills: err.skills.map(({ id, reason }) => `${id}: ${reason}`).join(", ") },
      },
    }
  }
  return null
}

function isChosenSkillError(err: unknown): err is ChosenSkillError {
  return (
    err instanceof Error && (err as Partial<ChosenSkillError>).code === "chosen_skill_undeliverable"
  )
}

/**
 * Diagnose a *successful* run that quietly took a lesser path.
 *
 * Disclosure, not a failure: the turn produced output, but not on the runtime
 * the user chose, and that changes cost and quality. Returns `null` when the
 * run took the path it was asked to.
 */
export function diagnoseDegradedReason(
  reason: AgentExecutionServiceResult["degradedReason"]
): ExecutionDiagnosis | null {
  if (!reason) return null
  return {
    code: DEGRADED_TO_CODE[reason],
    message: `agent execution degraded: ${reason}`,
    meta: { extra: { degradedReason: reason } },
  }
}
