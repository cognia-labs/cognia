import organizationModule from "./module"

describe("the organization manifest", () => {
  it("is a beta module with no real smoke yet", () => {
    expect(organizationModule).toMatchObject({
      id: "organization",
      kind: "module",
      stage: "beta",
      acceptance: { realSmoke: "pending" },
    })
  })

  it("depends on the collaboration module's client and the workspace roster's admin kit", () => {
    expect(organizationModule.dependsOn).toEqual(["collab", "workspace"])
  })
})
