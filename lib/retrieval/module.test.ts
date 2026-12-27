import { RETRIEVAL_TOOL_NAMES } from "./agent-tools"
import retrievalModule from "./module"

describe("the retrieval manifest", () => {
  it("contributes the rerank prompts lazily", async () => {
    const { prompts } = await retrievalModule.prompts!()
    expect(prompts.map((prompt) => prompt.id)).toEqual([
      "retrieval.rerank",
      "retrieval.rerank-request",
    ])
  })

  it("provides the retrieval-runtime port and the code retrieval domain", async () => {
    const provided = retrievalModule.provides ?? []
    expect(provided.map((entry) => entry.port)).toEqual(["retrieval-runtime", "retrieval-domain"])
    const { port } = (await provided[0].load()) as unknown as { port: Record<string, unknown> }
    expect(Object.keys(port).sort()).toEqual(["clearModels", "embedQuery", "vectorDeps"])
    const code = (await provided[1].load()) as unknown as { port: { domain: string } }
    expect(code.port.domain).toBe("code")
  })

  it("declares the retrieval_* tools as reads on the default permission path", async () => {
    const declare = retrievalModule.tools!.declare
    expect(Object.keys(declare).sort()).toEqual([...RETRIEVAL_TOOL_NAMES].sort())
    for (const name of RETRIEVAL_TOOL_NAMES)
      expect(declare[name]).toEqual({ consent: "default", effect: "read" })
    expect(retrievalModule.tools?.when).toEqual({ requires: ["session"] })
    const { toolFamily } = await retrievalModule.tools!.load()
    expect(typeof toolFamily.surface).toBe("function")
    expect(typeof toolFamily.run).toBe("function")
  })

  it("captures the tools' reach and runs the turn's search as its context", async () => {
    const { contributions } = await retrievalModule.context!.load()
    expect(contributions.map((contribution) => contribution.id)).toEqual(["reader", "search"])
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
