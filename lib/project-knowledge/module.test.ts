import projectKnowledgeModule from "./module"

describe("the project-knowledge manifest", () => {
  it("contributes no context of its own: the retrieval module injects its excerpts", () => {
    expect("context" in projectKnowledgeModule).toBe(false)
  })

  it("contributes no tools", () => {
    expect("tools" in projectKnowledgeModule).toBe(false)
  })

  it("is a retrieval domain, so a retrieval profile change rebuilds its corpora", async () => {
    const entry = projectKnowledgeModule.provides?.find(
      (provided) => provided.port === "retrieval-domain"
    )
    expect(entry).toBeDefined()
    const { port } = (await entry!.load()) as { port: { domain: string } }
    expect(port.domain).toBe("project")
  })
})
