import {
  AgentCapabilityUnsatisfiedError,
  AgentHostUnavailableError,
} from "@/lib/ai/agent/execution/agent-execution-service"
import {
  AgentCapabilityError,
  FrozenModelBindingError,
} from "@/lib/ai/agent/execution/agent-execution-handle"

import { RoutingNoCandidatesError } from "@cognia/provider-routing"
import { ChosenSkillError } from "@/lib/skills/chosen-skills"
import { modelNotChosenError, ProviderResolutionError } from "@/lib/ai/provider-resolution-error"
import { toDiagnostic } from "@/lib/diagnostics/to-diagnostic"

import { diagnoseDegradedReason, diagnoseExecutionError } from "./from-execution-error"

describe("diagnoseExecutionError", () => {
  it("names the capabilities that failed closed before any spend", () => {
    const out = diagnoseExecutionError(
      new AgentCapabilityUnsatisfiedError(["tools" as never, "streaming" as never])
    )
    expect(out?.code).toBe("capabilityUnsatisfied")
    expect(out?.meta.extra).toEqual({ missing: "tools, streaming" })
  })

  it("maps the per-command capability gate", () => {
    const out = diagnoseExecutionError(new AgentCapabilityError("streaming" as never, "agent_send"))
    expect(out?.code).toBe("capabilityUnsatisfied")
    expect(out?.meta.extra).toEqual({ capability: "streaming" })
  })

  it("maps an unreachable remote host", () => {
    expect(diagnoseExecutionError(new AgentHostUnavailableError("host-1"))?.code).toBe(
      "hostUnavailable"
    )
  })

  it("maps a model outside the session's frozen bindings", () => {
    expect(diagnoseExecutionError(new FrozenModelBindingError("gpt-9"))?.code).toBe(
      "frozenModelBinding"
    )
  })

  it("routes an unresolvable provider to the settings that fix it", () => {
    const out = diagnoseExecutionError(
      new ProviderResolutionError({
        reason: 'Provider "anthropic" is not configured.',
        code: "no_candidates",
        providerId: "anthropic",
      })
    )
    expect(out).toEqual({
      code: "providerMisconfigured",
      message: 'Provider "anthropic" is not configured.',
      meta: { providerId: "anthropic", extra: { resolutionCode: "no_candidates" } },
    })
  })

  it("asks for a model where nothing chose one", () => {
    expect(diagnoseExecutionError(modelNotChosenError())?.code).toBe("modelRequired")
  })

  it("tells an alias with no provider left from a server fault", () => {
    const error = new RoutingNoCandidatesError("fast", [
      { reasonCode: "provider-unavailable", count: 2 },
    ])
    expect(diagnoseExecutionError(error)).toEqual({
      code: "routingNoCandidates",
      meta: { extra: { alias: "fast", rejected: "provider-unavailable: 2" } },
    })
    const shown = toDiagnostic(error, { source: "chat" })
    expect(shown).toMatchObject({ code: "routingNoCandidates", retryable: false, message: "" })
    expect(shown.actions.map(({ kind }) => kind)).toEqual(["open-settings"])
  })

  it("says that Auto stayed on the plan, when a key is all that was left", () => {
    const rejected = [
      { reasonCode: "circuit-open" as const, count: 1 },
      { reasonCode: "keeps-plan" as const, count: 2 },
    ]
    expect(diagnoseExecutionError(new RoutingNoCandidatesError("auto", rejected))).toEqual({
      code: "autoKeepsPlan",
      meta: { extra: { alias: "auto", rejected: "circuit-open: 1, keeps-plan: 2" } },
    })
  })

  it("names the picked skills that stopped a run, and keeps why in the report", () => {
    const error = new ChosenSkillError([
      { id: "plug:hosted", name: "Hosted", reason: "managed" },
      { id: "skill_gone", reason: "not_found" },
    ])
    const shown = toDiagnostic(error, { source: "chat" })
    expect(shown).toMatchObject({
      code: "skillUnavailable",
      retryable: false,
      message: "Hosted, skill_gone",
      meta: { extra: { skills: "plug:hosted: managed, skill_gone: not_found" } },
      detail: expect.stringContaining("hosted by Anthropic"),
    })
  })

  it("returns null for anything else so the funnel keeps looking", () => {
    expect(diagnoseExecutionError(new Error("boom"))).toBeNull()
    expect(diagnoseExecutionError("boom")).toBeNull()
    expect(diagnoseExecutionError(null)).toBeNull()
  })
})

describe("diagnoseDegradedReason", () => {
  it("discloses a run that quietly took a lesser path", () => {
    // The turn produced output, but not on the runtime the user configured —
    // which changes cost and quality, and used to be reported nowhere.
    expect(diagnoseDegradedReason("sidecar-unavailable")?.code).toBe("sidecarUnreachable")
    expect(diagnoseDegradedReason("host-unavailable")?.code).toBe("hostUnavailable")
    expect(diagnoseDegradedReason("legacy-completion-fallback")?.code).toBe("degradedFallback")
    expect(diagnoseDegradedReason("external-agent-unavailable")?.code).toBe("agentUnavailable")
  })

  it("keeps the reason in metadata for telemetry correlation", () => {
    expect(diagnoseDegradedReason("host-unavailable")?.meta.extra).toEqual({
      degradedReason: "host-unavailable",
    })
  })

  it("returns null when the run took the path it was asked to", () => {
    expect(diagnoseDegradedReason(undefined)).toBeNull()
  })
})
