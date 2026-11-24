import { DEFAULT_PROJECT_KNOWLEDGE_SETTINGS, resolveProjectKnowledgeSettings } from "./index"

describe("resolveProjectKnowledgeSettings", () => {
  it("returns defaults for undefined / null", () => {
    expect(resolveProjectKnowledgeSettings(undefined)).toEqual(DEFAULT_PROJECT_KNOWLEDGE_SETTINGS)
    expect(resolveProjectKnowledgeSettings(null)).toEqual(DEFAULT_PROJECT_KNOWLEDGE_SETTINGS)
  })

  it("defaults enableProjectRag to true", () => {
    expect(resolveProjectKnowledgeSettings({}).enableProjectRag).toBe(true)
  })

  it("honours an explicit disable", () => {
    expect(resolveProjectKnowledgeSettings({ enableProjectRag: false }).enableProjectRag).toBe(
      false
    )
  })

  it("keeps only the switch: the count and the ranking are the shared retrieval budget", () => {
    const stored = { enableProjectRag: true, ragTopK: 9, retrievalStrategy: "hybrid" }
    expect(resolveProjectKnowledgeSettings(stored as never)).toEqual({ enableProjectRag: true })
  })
})
