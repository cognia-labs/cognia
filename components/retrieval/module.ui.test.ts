import retrievalUi from "./module.ui"

jest.mock("./retrieval-settings-section", () => ({
  __esModule: true,
  default: function RetrievalSettingsSection() {
    return null
  },
}))

describe("retrieval UI manifest", () => {
  it("puts the 检索 section right after Memory in Capabilities", () => {
    const [section] = retrievalUi.settingsSections ?? []
    expect(section).toMatchObject({
      id: "retrieval",
      group: "capabilities",
      icon: "Search",
      label: "retrieval.settingsSection.label",
      description: "retrieval.settingsSection.description",
      after: "memory",
    })
    expect(section.keywords).toEqual(
      expect.arrayContaining(["embedding", "vector store", "rerank", "检索", "向量模型"])
    )
  })

  it("loads the section lazily", async () => {
    const [section] = retrievalUi.settingsSections ?? []
    const loaded = (await section.load()) as { default: unknown }
    expect(typeof loaded.default).toBe("function")
  })
})
