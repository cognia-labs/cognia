import {
  TWIN_EMBEDDING_REBUILD_REQUIRED,
  buildTwinEmbeddingIndexRecord,
  describeTwinIndexMismatch,
  expectedTwinEmbeddingDimensions,
  sameEmbeddingModel,
  twinEmbeddingFingerprint,
  twinIndexRebuildRequired,
} from "./twin-embedding"

describe("fingerprint + index comparison", () => {
  it("formats the fingerprint as provider::model::dimensions", () => {
    expect(
      twinEmbeddingFingerprint({
        provider: "cohere",
        model: "embed-english-v3.0",
        dimensions: 1024,
      })
    ).toBe("cohere::embed-english-v3.0::1024")
    expect(twinEmbeddingFingerprint({ provider: "ollama", model: "m" })).toBe("ollama::m::unknown")
  })

  it("builds an index record carrying its fingerprint", () => {
    expect(
      buildTwinEmbeddingIndexRecord({
        provider: "mistral",
        model: "mistral-embed",
        dimensions: 1024,
        builtAt: 7,
      })
    ).toEqual({
      provider: "mistral",
      model: "mistral-embed",
      dimensions: 1024,
      fingerprint: "mistral::mistral-embed::1024",
      builtAt: 7,
    })
  })

  it("requires a rebuild only when a recorded index names another model", () => {
    const index = buildTwinEmbeddingIndexRecord({
      provider: "cohere",
      model: "embed-english-v3.0",
      dimensions: 1024,
      builtAt: 1,
    })
    // Same dimension (1024), different model — exactly the silent-corruption case.
    expect(twinIndexRebuildRequired({ provider: "mistral", model: "mistral-embed" }, index)).toBe(
      true
    )
    expect(
      twinIndexRebuildRequired({ provider: "cohere", model: "embed-english-v3.0" }, index)
    ).toBe(false)
    // Legacy index (no record) keeps the dimension-guard-only behaviour.
    expect(twinIndexRebuildRequired({ provider: "mistral", model: "x" }, undefined)).toBe(false)
  })

  it("describes a mismatch with the machine-readable rebuild-required prefix", () => {
    const index = buildTwinEmbeddingIndexRecord({
      provider: "cohere",
      model: "embed-english-v3.0",
      dimensions: 1024,
      builtAt: 1,
    })
    const reason = describeTwinIndexMismatch({ provider: "voyage", model: "voyage-3" }, index)
    expect(reason.startsWith(`${TWIN_EMBEDDING_REBUILD_REQUIRED}:`)).toBe(true)
    expect(reason).toContain("cohere::embed-english-v3.0::1024")
    expect(reason).toContain("voyage::voyage-3")
  })

  it("compares provider + model only", () => {
    expect(
      sameEmbeddingModel({ provider: "openai", model: "a" }, { provider: "openai", model: "a" })
    ).toBe(true)
    expect(
      sameEmbeddingModel({ provider: "openai", model: "a" }, { provider: "openai", model: "b" })
    ).toBe(false)
  })
})

describe("helpers", () => {
  it("reports the catalog dimension for known models", () => {
    expect(
      expectedTwinEmbeddingDimensions({ provider: "cohere", model: "embed-english-v3.0" })
    ).toBe(1024)
  })
})
