import { acceptsAdditionalRoots } from "./additional-roots"

const profile = (level: "native" | "equivalent" | "unsupported" | "unknown") => ({
  effective: {
    "workspace.additional-roots": { level, evidence: "adapter-code" as const },
  } as never,
})

describe("acceptsAdditionalRoots", () => {
  it("hands extra roots only to an agent that takes them", () => {
    expect(acceptsAdditionalRoots(profile("native"), { cogniaFileTools: false })).toBe(true)
    expect(acceptsAdditionalRoots(profile("equivalent"), { cogniaFileTools: true })).toBe(true)
  })

  it("does not count Cognia's tools in a run that mounts none", () => {
    expect(acceptsAdditionalRoots(profile("equivalent"), { cogniaFileTools: false })).toBe(false)
  })

  it("keeps a refusing or unmeasured agent on the primary repository", () => {
    const run = { cogniaFileTools: true }
    expect(acceptsAdditionalRoots(profile("unsupported"), run)).toBe(false)
    expect(acceptsAdditionalRoots(profile("unknown"), run)).toBe(false)
    expect(acceptsAdditionalRoots(null, run)).toBe(false)
    expect(acceptsAdditionalRoots({ effective: {} as never }, run)).toBe(false)
  })
})
