jest.mock("./load-samples", () => ({ loadRunEstimateContext: jest.fn() }))

import { externalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"

import { EMPTY_ESTIMATE, type RunSample } from "./estimate"
import { estimateLaunch, estimateLaunchNow, prepareQuery } from "./launch"
import { loadRunEstimateContext } from "./load-samples"

const loadMock = loadRunEstimateContext as jest.Mock

const NOW = 1_800_000_000_000
const resolvePreset = (id: string) => (id === "cfg" ? "codex" : undefined)

function sample(over: Partial<RunSample> = {}): RunSample {
  return {
    surface: "team",
    harness: "builtin",
    modelFamily: "claude-sonnet",
    endedAt: NOW - 1000,
    durationMs: 60_000,
    tokens: {
      input: 1000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
    },
    stoppedEarly: false,
    ...over,
  }
}

describe("prepareQuery", () => {
  it("derives family from the model and harness from the provider", () => {
    expect(
      prepareQuery(
        { surface: "goal", model: "claude-sonnet-4-5", providerId: "anthropic" },
        resolvePreset
      )
    ).toEqual({
      surface: "goal",
      model: "claude-sonnet-4-5",
      providerId: "anthropic",
      modelFamily: "claude-sonnet",
      harness: "builtin",
    })
    expect(
      prepareQuery({ surface: "goal", providerId: externalAgentProviderId("cfg") }, resolvePreset)
        .harness
    ).toBe("ext:codex")
  })

  it("keeps an explicit harness, including unknown", () => {
    expect(
      prepareQuery({ surface: "team", harness: null, providerId: "x" }, resolvePreset).harness
    ).toBeNull()
    expect(prepareQuery({ surface: "team", harness: "mixed" }, resolvePreset).harness).toBe("mixed")
  })

  it("leaves harness undefined with no provider to derive it from", () => {
    expect("harness" in prepareQuery({ surface: "goal" }, resolvePreset)).toBe(false)
    expect(prepareQuery({ surface: "goal" }, resolvePreset).modelFamily).toBeNull()
  })
})

describe("estimateLaunch", () => {
  const context = {
    samples: [
      ...Array.from({ length: 5 }, () => sample()),
      ...Array.from({ length: 5 }, () => sample({ harness: "ext:codex", durationMs: 180_000 })),
    ],
    resolvePreset,
  }

  it("answers from the history of the harness the provider names", () => {
    const builtin = estimateLaunch({ surface: "team", providerId: "anthropic" }, context, NOW)
    expect(builtin.durationMs?.p50).toBe(60_000)
    const codex = estimateLaunch(
      { surface: "team", providerId: externalAgentProviderId("cfg") },
      context,
      NOW
    )
    expect(codex.durationMs?.p50).toBe(180_000)
  })

  it("answers nothing for a dormant surface", () => {
    expect(estimateLaunch({ surface: "bot" }, context, NOW)).toEqual(EMPTY_ESTIMATE)
  })
})

describe("estimateLaunchNow", () => {
  it("estimates against the loaded context", async () => {
    loadMock.mockResolvedValue({
      samples: [sample(), sample(), sample(), sample(), sample()],
      resolvePreset,
    })
    const est = await estimateLaunchNow({ surface: "team", providerId: "anthropic" }, NOW)
    expect(loadMock).toHaveBeenCalledWith({ now: NOW })
    expect(est.confidence).toBe("few")
  })
})
