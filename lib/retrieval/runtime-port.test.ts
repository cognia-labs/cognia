jest.mock("./runtime", () => ({
  tryBuildRetrievalVectorDeps: jest.fn(async () => ({ vectorBackend: "native" })),
}))
jest.mock("./safe-embedding", () => ({
  generateSafeEmbedding: jest.fn(async () => ({ embedding: [0.5], dimensions: 1 })),
}))

import { tryBuildRetrievalVectorDeps } from "./runtime"
import { generateSafeEmbedding } from "./safe-embedding"
import { port } from "./runtime-port"

describe("the retrieval-runtime port", () => {
  it("hands out the vector deps the runtime builds", async () => {
    await expect(port.vectorDeps()).resolves.toEqual({ vectorBackend: "native" })
    expect(tryBuildRetrievalVectorDeps).toHaveBeenCalled()
  })

  it("embeds a query through the safe gateway and returns only the vector", async () => {
    const input = {
      profileId: "project:p1",
      purpose: "query" as const,
      embedding: { provider: "openai", model: "m", apiKey: "sk" } as never,
      vectorBackend: "native" as const,
    }
    await expect(port.embedQuery("what changed", input)).resolves.toEqual({ embedding: [0.5] })
    expect(generateSafeEmbedding).toHaveBeenCalledWith("what changed", input)
  })
})
