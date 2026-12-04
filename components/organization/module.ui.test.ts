import organizationUi from "./module.ui"

describe("the organization UI manifest", () => {
  it("registers the people section under account, right after the account section", async () => {
    expect(organizationUi.id).toBe("organization")
    expect(organizationUi.settingsSections).toHaveLength(1)
    const [section] = organizationUi.settingsSections!
    expect(section).toMatchObject({
      id: "organization-people",
      group: "account",
      icon: "Users",
      after: "account",
      label: "organization.settingsSection.people.label",
      description: "organization.settingsSection.people.description",
    })
    expect(section!.keywords).toEqual(expect.arrayContaining(["people", "组织"]))
    const loaded = await section!.load()
    expect(typeof loaded.default).toBe("function")
  })
})
