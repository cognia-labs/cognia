import { answeredDeployment, answeredRunMetadata } from "./answered-deployment"

const result = (provider_id: string, model_id: string, extra: Record<string, unknown> = {}) => ({
  type: "result",
  served_by: { provider_id, model_id, ...extra },
})

describe("answeredDeployment", () => {
  it("is the requested deployment when the runtime names none", () => {
    expect(answeredDeployment({ provider: "openai", model: "gpt-4o" }, { type: "result" })).toEqual(
      {
        providerId: "openai",
        modelId: "gpt-4o",
      }
    )
  })

  it("keeps the requested model when the provider answers under a dated name", () => {
    expect(
      answeredDeployment(
        { provider: "openai", model: "gpt-4o" },
        result("openai", "gpt-4o-2024-08-06")
      )
    ).toEqual({ providerId: "openai", modelId: "gpt-4o", reportedModelId: "gpt-4o-2024-08-06" })
  })

  it("keeps a requested alias that the provider answers under its full name", () => {
    expect(
      answeredDeployment(
        { model: "opus", fallbackModel: "sonnet" },
        result("anthropic", "claude-opus-4-8")
      )
    ).toEqual({ providerId: "anthropic", modelId: "opus", reportedModelId: "claude-opus-4-8" })
  })

  it.each([
    ["claude-sonnet-4-6", undefined],
    ["claude-sonnet-4-6-20260101", "claude-sonnet-4-6-20260101"],
  ])("names the runtime's own fallback model when %s answered", (reported, reportedModelId) => {
    expect(
      answeredDeployment(
        { provider: "anthropic", model: "claude-opus-4-8", fallbackModel: "claude-sonnet-4-6" },
        result("anthropic", reported)
      )
    ).toEqual({
      providerId: "anthropic",
      modelId: "claude-sonnet-4-6",
      ...(reportedModelId ? { reportedModelId } : {}),
      fallback: { attempts: 1, reason: "fallback-transient" },
    })
  })

  it("does not take a model for the fallback because their names start alike", () => {
    const sent = { provider: "openai", model: "gpt-4o", fallbackModel: "gpt-4o-mini" }
    expect(answeredDeployment(sent, result("openai", "gpt-4o-2024-08-06")).modelId).toBe("gpt-4o")
    expect(answeredDeployment(sent, result("openai", "gpt-4o-mini-2024-07-18")).modelId).toBe(
      "gpt-4o-mini"
    )
  })

  it("names the deployment an engine that routed the turn itself says answered", () => {
    expect(
      answeredDeployment(
        { provider: "openai", model: "gpt-4o" },
        result("openai", "gpt-5", { fallback_attempts: 2, fallback_reason: "fallback-context" })
      )
    ).toEqual({
      providerId: "openai",
      modelId: "gpt-5",
      fallback: { attempts: 2, reason: "fallback-context" },
    })
    expect(
      answeredDeployment({ provider: "openai", model: "gpt-4o" }, result("deepseek", "gpt-4o"))
    ).toEqual({
      providerId: "deepseek",
      modelId: "gpt-4o",
      fallback: { attempts: 1, reason: "fallback-transient" },
    })
  })

  it("takes the reported deployment when nobody knows what was sent", () => {
    expect(answeredDeployment(undefined, result("openai", "gpt-4o-2024-08-06"))).toEqual({
      providerId: "openai",
      modelId: "gpt-4o-2024-08-06",
    })
  })
})

describe("answeredRunMetadata", () => {
  const sent = { provider: "b", model: "m" }

  it("records a dated name beside the deployment and no fallback", () => {
    expect(
      answeredRunMetadata(sent, answeredDeployment(sent, result("b", "m-2024-08-06")))
    ).toEqual({ providerId: "b", modelId: "m", reportedModelId: "m-2024-08-06" })
  })

  it("counts every fallback between the first request and the answer", () => {
    const answered = answeredDeployment(
      sent,
      result("c", "m", { fallback_attempts: 1, fallback_reason: "fallback-transient:timeout" })
    )
    expect(
      answeredRunMetadata(sent, answered, {
        requestedProviderId: "a",
        requestedModelId: "m",
        attempts: 1,
        reason: "fallback-transient:server-error",
      })
    ).toEqual({
      providerId: "c",
      modelId: "m",
      requestedProviderId: "a",
      requestedModelId: "m",
      fallback: {
        fromProviderId: "a",
        fromModelId: "m",
        reason: "fallback-transient:server-error",
        attempts: 2,
      },
    })
  })

  it("discloses a first choice that was passed over without being asked", () => {
    expect(
      answeredRunMetadata(sent, answeredDeployment(sent, undefined), {
        requestedProviderId: "a",
        requestedModelId: "m",
        attempts: 0,
      }).fallback
    ).toEqual({
      fromProviderId: "a",
      fromModelId: "m",
      reason: "fallback-transient",
      attempts: 1,
    })
  })
})
