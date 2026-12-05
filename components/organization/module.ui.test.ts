import organizationUi from "./module.ui"

describe("the organization UI manifest", () => {
  it("registers the people section under account, right after the account section", async () => {
    expect(organizationUi.id).toBe("organization")
    expect(organizationUi.settingsSections).toHaveLength(2)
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

  it("registers the shared workspaces section right after the people section", async () => {
    const section = organizationUi.settingsSections![1]
    expect(section).toMatchObject({
      id: "organization-workspaces",
      group: "account",
      icon: "FolderKanban",
      after: "organization-people",
      label: "organization.settingsSection.workspaces.label",
      description: "organization.settingsSection.workspaces.description",
    })
    expect(section!.keywords).toEqual(expect.arrayContaining(["archive", "共享工作区"]))
    const loaded = await section!.load()
    expect(typeof loaded.default).toBe("function")
  })
})
