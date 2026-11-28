import artifactAppModule from "./module"

describe("the artifact-app manifest", () => {
  it("is a beta module whose real smoke is still pending (ADR-0261)", () => {
    expect(artifactAppModule).toMatchObject({
      id: "artifact-app",
      kind: "module",
      stage: "beta",
      acceptance: { realSmoke: "pending" },
      messages: "artifactApp",
    })
  })

  it("owns installs, data and snapshots, and depends on the artifact and data modules", () => {
    expect(artifactAppModule.tables).toEqual([
      "artifactAppInstalls",
      "artifactAppData",
      "artifactAppDataSnapshots",
    ])
    // `data` for its live-query hook; never a module that would import it back.
    expect(artifactAppModule.dependsOn).toEqual(["artifact", "data"])
  })

  it("provides the artifact-installs port and a context contribution", async () => {
    const [provided] = artifactAppModule.provides!
    expect(provided.port).toBe("artifact-installs")
    const context = await artifactAppModule.context!.load()
    expect(context.contributions.map((c) => c.id)).toEqual(["installed"])
  })
})
