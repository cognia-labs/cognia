import retrievalModule from "./module"

describe("the retrieval manifest", () => {
  it("contributes the rerank prompts lazily", async () => {
    const { prompts } = await retrievalModule.prompts!()
    expect(prompts.map((prompt) => prompt.id)).toEqual([
      "retrieval.rerank",
      "retrieval.rerank-request",
    ])
  })

  it("provides the retrieval-runtime port", async () => {
    const provided = retrievalModule.provides ?? []
    expect(provided.map((entry) => entry.port)).toEqual(["retrieval-runtime"])
    const { port } = (await provided[0].load()) as unknown as { port: Record<string, unknown> }
    expect(Object.keys(port).sort()).toEqual(["embedQuery", "vectorDeps"])
  })

  it("runs the rebuild drain on the renderer hosts and says why the brain has none", () => {
    const [runtime] = retrievalModule.runtimes ?? []
    expect(runtime).toMatchObject({
      name: "retrieval-reindex",
      adapters: { desktop: "./runtime/reindex-worker", mobile: "./runtime/reindex-worker" },
    })
    expect(runtime.absent?.brain).toEqual(expect.any(String))
  })

  it("exposes the ingest deps every domain builds with", () => {
    expect(retrievalModule.api).toContain("lib/retrieval/ingest/deps.ts")
  })
})
