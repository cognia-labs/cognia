import { contextSourcesOf } from "./context-sources"

describe("contextSourcesOf", () => {
  it("reads one contribution's report from SendOptions.contextSources", () => {
    const sources = {
      "retrieval.search": {
        budget: { limit: 10, used: 0, truncated: false },
        degraded: true,
        reasons: [],
      },
    }
    expect(contextSourcesOf(sources, "retrieval.search")?.degraded).toBe(true)
    expect(contextSourcesOf(undefined, "retrieval.search")).toBeUndefined()
    expect(contextSourcesOf({}, "retrieval.search")).toBeUndefined()
  })
})
