import { externalImageInputVerdict } from "./image-input"

describe("externalImageInputVerdict", () => {
  const base = {
    agentName: "Pi",
    hostLane: false,
    hostTakesImages: true,
    agentImages: "native" as const,
    modelVision: true,
    modelName: "Flash",
  }

  it("accepts when the agent and its model can see images, or nothing says otherwise", () => {
    expect(externalImageInputVerdict(base)).toEqual({ accepted: true })
    expect(
      externalImageInputVerdict({ ...base, agentImages: "unknown", modelVision: undefined })
    ).toEqual({ accepted: true })
  })

  it("names an older Host first, then an agent with no image input, then the model", () => {
    expect(
      externalImageInputVerdict({
        ...base,
        hostLane: true,
        hostTakesImages: false,
        agentImages: "unsupported",
      })
    ).toEqual({ accepted: false, reason: "host-outdated", agentName: "Pi" })
    expect(
      externalImageInputVerdict({ ...base, agentImages: "unsupported", modelVision: false })
    ).toEqual({ accepted: false, reason: "agent-no-images", agentName: "Pi" })
    expect(externalImageInputVerdict({ ...base, modelVision: false })).toEqual({
      accepted: false,
      reason: "model-no-vision",
      modelName: "Flash",
      agentName: "Pi",
    })
  })

  it("does not blame a model it cannot name", () => {
    expect(
      externalImageInputVerdict({ ...base, modelVision: false, modelName: undefined })
    ).toEqual({ accepted: true })
  })
})
