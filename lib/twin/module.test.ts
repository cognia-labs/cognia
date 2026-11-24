import twinModule from "./module"

describe("the twin manifest", () => {
  it("contributes its distillation and template prompts lazily", async () => {
    const { prompts } = await twinModule.prompts!()
    // The reranking prompts belong to the retrieval module.
    expect(prompts).toHaveLength(13)
  })

  it("asks for memory namespaces and eval benchmarks, coping without each", () => {
    expect(twinModule.requires).toEqual(["memory-namespaces?", "eval-benchmarks?"])
  })

  it("is a retrieval domain, so a retrieval profile change rebuilds its corpora", async () => {
    const entry = twinModule.provides?.find((provided) => provided.port === "retrieval-domain")
    expect(entry).toBeDefined()
    const { port } = (await entry!.load()) as { port: { domain: string } }
    expect(port.domain).toBe("twin")
  })
})
