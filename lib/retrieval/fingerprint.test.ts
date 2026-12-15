import { DEFAULT_RETRIEVAL_SETTINGS, type RetrievalSettings } from "@/types/retrieval/settings"
import {
  KEYWORD_PROFILE_FINGERPRINT,
  generationProfileFingerprint,
  retrievalProfileFingerprint,
  vectorProfileFingerprint,
} from "./fingerprint"

const ready: RetrievalSettings = {
  ...DEFAULT_RETRIEVAL_SETTINGS,
  storage: { vectorBackend: "native" },
  embedding: { provider: "openai", model: "text-embedding-3-small", apiKey: "sk" },
}

describe("retrieval profile fingerprints", () => {
  it("distinguishes deployments without persisting an endpoint or API key", () => {
    const embedding = { ...ready.embedding, baseURL: "https://one.test/secret" }
    const profile = retrievalProfileFingerprint({ ...ready, embedding })
    expect(profile).not.toContain("secret")
    expect(profile).not.toBe(
      retrievalProfileFingerprint({
        ...ready,
        embedding: { ...embedding, baseURL: "https://two.test/secret" },
      })
    )
    expect(profile).toBe(
      retrievalProfileFingerprint({ ...ready, embedding: { ...embedding, apiKey: "rotated" } })
    )
    expect(
      generationProfileFingerprint({ vectorBackend: "native", embedding, dimensions: 2 })
    ).toBe(`${profile}::2`)
  })
  it("is keyword while the embedding is not ready, whatever the backend", () => {
    expect(retrievalProfileFingerprint(DEFAULT_RETRIEVAL_SETTINGS)).toBe("keyword")
    expect(
      retrievalProfileFingerprint({ ...ready, embedding: { ...ready.embedding, apiKey: "" } })
    ).toBe(KEYWORD_PROFILE_FINGERPRINT)
  })

  it("names the backend, provider and model once the embedding is ready", () => {
    expect(retrievalProfileFingerprint(ready)).toBe("native:openai::text-embedding-3-small")
    expect(retrievalProfileFingerprint({ ...ready, storage: { vectorBackend: "qdrant" } })).toBe(
      "qdrant:openai::text-embedding-3-small"
    )
  })

  it("adds the vector length once a generation has vectors", () => {
    expect(
      vectorProfileFingerprint({
        vectorBackend: "native",
        provider: "openai",
        model: "m",
        dimensions: 1536,
      })
    ).toBe("native:openai::m::1536")
  })

  it("stamps a generation without vectors as keyword", () => {
    expect(generationProfileFingerprint({ vectorBackend: "native" })).toBe("keyword")
    expect(
      generationProfileFingerprint({
        vectorBackend: "native",
        embedding: { provider: "openai", model: "m" },
      })
    ).toBe("keyword")
    expect(
      generationProfileFingerprint({
        vectorBackend: "qdrant",
        embedding: { provider: "openai", model: "m" },
        dimensions: 3,
      })
    ).toBe("qdrant:openai::m::3")
  })

  it("keeps the settings fingerprint a prefix of the generations it writes", () => {
    const written = generationProfileFingerprint({
      vectorBackend: ready.storage.vectorBackend,
      embedding: ready.embedding,
      dimensions: 1536,
    })
    expect(written.startsWith(retrievalProfileFingerprint(ready))).toBe(true)
  })
})
