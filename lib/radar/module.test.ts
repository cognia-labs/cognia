import radarModule from "./module"

describe("radar module manifest", () => {
  it("declares a stable module whose real-world smoke is still owed", () => {
    expect(radarModule).toMatchObject({ id: "radar", kind: "module", stage: "stable" })
    expect(radarModule.acceptance).toEqual({ realSmoke: "pending" })
  })

  it("claims its report table and builds on capture, integrations, the scheduler, and the twin", () => {
    expect(radarModule.tables).toEqual(["radarReports"])
    expect(radarModule.owns).toEqual(["lib/db/radar-reports.ts"])
    expect(radarModule.dependsOn).toEqual(["capture", "integrations", "scheduler", "twin"])
  })

  it("contributes no nav destination: its report is a Settings section", () => {
    expect("nav" in radarModule).toBe(false)
    expect(radarModule.messages).toBe("radar")
  })
})
