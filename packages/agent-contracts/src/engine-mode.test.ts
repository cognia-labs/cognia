import { DEFAULT_ENGINE_MODE, ENGINE_MODES, isEngineMode, resolveEngineMode } from "./engine-mode"

describe("engine mode", () => {
  it("names the two modes, enhanced first and by default", () => {
    expect(ENGINE_MODES).toEqual(["enhanced", "pure"])
    expect(DEFAULT_ENGINE_MODE).toBe("enhanced")
    expect(Object.isFrozen(ENGINE_MODES)).toBe(true)
  })

  it("recognises only the two modes", () => {
    expect(isEngineMode("enhanced")).toBe(true)
    expect(isEngineMode("pure")).toBe(true)
    for (const value of ["", "Pure", "native", undefined, null, 1, {}]) {
      expect(isEngineMode(value)).toBe(false)
    }
  })

  it("prefers the thread's pick, then the engine default, then enhanced", () => {
    expect(resolveEngineMode("pure", "enhanced")).toBe("pure")
    expect(resolveEngineMode(undefined, "pure")).toBe("pure")
    expect(resolveEngineMode(undefined, undefined)).toBe("enhanced")
  })

  it("treats an unknown stored value as absent", () => {
    expect(resolveEngineMode("bare", "pure")).toBe("pure")
    expect(resolveEngineMode("bare", "loud")).toBe("enhanced")
  })
})
