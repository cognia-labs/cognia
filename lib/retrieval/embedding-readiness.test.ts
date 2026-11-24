import { isRetrievalEmbeddingReady } from "./embedding-readiness"

describe("isRetrievalEmbeddingReady", () => {
  it("needs a model", () => {
    expect(isRetrievalEmbeddingReady({ provider: "openai", model: " ", apiKey: "sk" })).toBe(false)
  })

  it("needs a key for a cloud provider", () => {
    expect(isRetrievalEmbeddingReady({ provider: "openai", model: "m", apiKey: "" })).toBe(false)
    expect(isRetrievalEmbeddingReady({ provider: "openai", model: "m", apiKey: "sk" })).toBe(true)
  })

  it("needs a base URL, not a key, for a local engine", () => {
    expect(isRetrievalEmbeddingReady({ provider: "ollama", model: "nomic", apiKey: "" })).toBe(
      false
    )
    expect(
      isRetrievalEmbeddingReady({
        provider: "ollama",
        model: "nomic",
        apiKey: "",
        baseURL: "http://localhost:11434",
      })
    ).toBe(true)
  })

  it("accepts Bedrock without a key (the AWS credential chain signs it)", () => {
    expect(
      isRetrievalEmbeddingReady({
        provider: "amazon-bedrock",
        model: "amazon.titan-embed-text-v2:0",
        apiKey: "",
      })
    ).toBe(true)
  })
})
