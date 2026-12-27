import type { LocalModelInfo } from "@cognia/provider-types/local-provider"

import { localModelsPatch } from "./discovered-models"

const models = [
  { id: "a", owned_by: "ollama", context_length: 8192 },
  { id: "b" },
] as LocalModelInfo[]
const row = { providerId: "ollama", enabled: true }

describe("localModelsPatch", () => {
  it("writes the listed models and stamps the listing", () => {
    expect(localModelsPatch({ ...row, defaultModel: "a" }, models)).toEqual({
      discoveredModels: [
        { id: "a", name: "a", provider: "ollama", contextLength: 8192 },
        { id: "b", name: "b", provider: undefined, contextLength: undefined },
      ],
      discoveredModelsLastFetched: expect.any(Number),
    })
  })

  it("moves a default the engine no longer has to an enabled model, then to the first", () => {
    const gone = { ...row, defaultModel: "gone" }
    expect(localModelsPatch({ ...gone, enabledModels: ["b"] }, models).defaultModel).toBe("b")
    expect(localModelsPatch(gone, models).defaultModel).toBe("a")
    expect(localModelsPatch(undefined, models).defaultModel).toBe("a")
  })

  it("never makes an embedding model the default, and marks it so no chat offers it", () => {
    const installed = [{ id: "nomic-embed-text" }, { id: "llama3.2" }] as LocalModelInfo[]
    const patch = localModelsPatch(
      { ...row, defaultModel: "", enabledModels: ["nomic-embed-text"] },
      installed
    )
    expect(patch.defaultModel).toBe("llama3.2")
    expect(patch.discoveredModels).toEqual([
      expect.objectContaining({ id: "nomic-embed-text", supportsEmbedding: true }),
      expect.not.objectContaining({ supportsEmbedding: expect.anything() }),
    ])
    expect(localModelsPatch(undefined, installed.slice(0, 1))).not.toHaveProperty("defaultModel")
  })

  it("keeps the default when the engine lists nothing", () => {
    expect(localModelsPatch({ ...row, defaultModel: "a" }, [])).not.toHaveProperty("defaultModel")
  })
})
