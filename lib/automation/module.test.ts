import automationModule from "./module"
import { ACCEPTANCE_TOOL_NAMES, PROPOSE_ACCEPTANCE_TOOL_NAME } from "./agent-tools"

describe("the automation manifest", () => {
  const declare = automationModule.tools!.declare

  it("declares the acceptance tools and the three bound window operations", () => {
    expect(Object.keys(declare).sort()).toEqual(
      [
        ...ACCEPTANCE_TOOL_NAMES,
        PROPOSE_ACCEPTANCE_TOOL_NAME,
        "desktop_window_read",
        "desktop_window_act",
        "desktop_window_wait",
      ].sort()
    )
  })

  it("allows all three acceptance tools; only the evidence tools write, and none can be cancelled", () => {
    for (const name of [...ACCEPTANCE_TOOL_NAMES, PROPOSE_ACCEPTANCE_TOOL_NAME] as const) {
      const declaration = declare[name]
      expect(declaration.consent).toBe("allow")
      expect(declaration.effect).toBe(name === PROPOSE_ACCEPTANCE_TOOL_NAME ? "read" : "write")
      expect(declaration.cancellable).toBe(false)
    }
  })

  it("requires fresh approval for every window observation, action and verification", () => {
    expect(declare.desktop_window_act).toEqual({ consent: "per-call", effect: "write" })
    expect(declare.desktop_window_read).toEqual({ consent: "per-call", effect: "read" })
    expect(declare.desktop_window_wait).toEqual({ consent: "per-call", effect: "read" })
  })

  it("loads its tool family lazily", async () => {
    expect(automationModule.tools?.when).toEqual({ hosts: ["desktop"] })
    const { toolFamily } = await automationModule.tools!.load()
    expect(typeof toolFamily.surface).toBe("function")
    expect(typeof toolFamily.run).toBe("function")
  })
})
