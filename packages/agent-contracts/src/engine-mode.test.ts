import {
  DEFAULT_ENGINE_MODE,
  ENGINE_MODES,
  isEngineMode,
  resolveEngineModeForLane,
  supportedEngineModes,
} from "./engine-mode"

describe("engine mode", () => {
  it("names all modes, enhanced first and by default", () => {
    expect(ENGINE_MODES).toEqual(["enhanced", "pure", "minimal"])
    expect(DEFAULT_ENGINE_MODE).toBe("enhanced")
    expect(Object.isFrozen(ENGINE_MODES)).toBe(true)
  })

  it("recognises only the declared modes", () => {
    expect(isEngineMode("enhanced")).toBe(true)
    expect(isEngineMode("pure")).toBe(true)
    expect(isEngineMode("minimal")).toBe(true)
    for (const value of ["", "Pure", "native", undefined, null, 1, {}]) {
      expect(isEngineMode(value)).toBe(false)
    }
  })

  it("selects legal modes for each engine and applies its own default after a switch", () => {
    expect(supportedEngineModes("ai-sdk")).toEqual(["enhanced", "minimal"])
    expect(resolveEngineModeForLane("ai-sdk", "minimal", "enhanced")).toBe("minimal")
    expect(resolveEngineModeForLane("ai-sdk", "pure", "minimal")).toBe("minimal")
    expect(resolveEngineModeForLane("ai-sdk", "pure", "pure")).toBe("enhanced")
    for (const lane of ["claude-agent-sdk", "codex-app-server"] as const) {
      expect(supportedEngineModes(lane)).toEqual(["enhanced", "pure"])
      expect(resolveEngineModeForLane(lane, "minimal", "pure")).toBe("pure")
      expect(resolveEngineModeForLane(lane, "minimal", "minimal")).toBe("enhanced")
    }
  })

  it("prefers the thread's pick, then the engine default, then enhanced", () => {
    expect(resolveEngineModeForLane("claude-agent-sdk", "pure", "enhanced")).toBe("pure")
    expect(resolveEngineModeForLane("claude-agent-sdk", undefined, "pure")).toBe("pure")
    expect(resolveEngineModeForLane("claude-agent-sdk", undefined, undefined)).toBe("enhanced")
  })

  it("treats an unknown stored value as absent", () => {
    expect(resolveEngineModeForLane("claude-agent-sdk", "bare", "pure")).toBe("pure")
    expect(resolveEngineModeForLane("claude-agent-sdk", "bare", "loud")).toBe("enhanced")
  })
})
