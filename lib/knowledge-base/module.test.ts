import knowledgeBaseModule from "./module"

describe("the knowledge-base manifest", () => {
  it("has no tools of its own: the agent reads its bases through the retrieval_* tools", () => {
    expect("tools" in knowledgeBaseModule).toBe(false)
  })

  it("loads its reading-scope contribution lazily", async () => {
    const { contributions } = await knowledgeBaseModule.context!.load()
    expect(contributions.map((contribution) => contribution.id)).toEqual(["reader"])
  })

  it("is a retrieval domain, so a retrieval profile change rebuilds its corpora", async () => {
    const entry = knowledgeBaseModule.provides?.find(
      (provided) => provided.port === "retrieval-domain"
    )
    expect(entry).toBeDefined()
    const { port } = (await entry!.load()) as { port: { domain: string } }
    expect(port.domain).toBe("kb")
  })
})
