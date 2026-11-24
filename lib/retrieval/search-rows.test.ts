jest.mock("@/lib/db/retrieval-control", () => ({
  getRetrievalGenerationFingerprints: jest.fn(),
}))

import { getRetrievalGenerationFingerprints } from "@/lib/db/retrieval-control"
import { KEYWORD_PROFILE_FINGERPRINT } from "./fingerprint"
import { rowsGenerationKey, vectorCollectionResolver } from "./search-rows"

const fingerprints = jest.mocked(getRetrievalGenerationFingerprints)

describe("vectorCollectionResolver", () => {
  it("drops the collection of a keyword-only generation and keeps a vector one", async () => {
    fingerprints.mockResolvedValue(
      new Map([
        ["gen-kw", KEYWORD_PROFILE_FINGERPRINT],
        ["gen-vec", "native:openai::text-embedding-3-small::1536"],
      ])
    )
    const keyword = { generationId: "gen-kw", vectorCollection: "c_kw" }
    const vector = { generationId: "gen-vec", vectorCollection: "c_vec" }
    const collectionOf = await vectorCollectionResolver([keyword, vector])
    expect(fingerprints).toHaveBeenCalledWith(["gen-kw", "gen-vec"])
    expect(collectionOf(keyword)).toBeUndefined()
    expect(collectionOf(vector)).toBe("c_vec")
  })

  it("keeps the collection of a row from before generations, or of an unknown generation", async () => {
    fingerprints.mockResolvedValue(new Map())
    const collectionOf = await vectorCollectionResolver([
      { vectorCollection: "c_legacy" },
      { generationId: "gen-gone", vectorCollection: "c_gone" },
    ])
    expect(collectionOf({ vectorCollection: "c_legacy" })).toBe("c_legacy")
    expect(collectionOf({ generationId: "gen-gone", vectorCollection: "c_gone" })).toBe("c_gone")
  })

  it("treats an empty collection name as none", async () => {
    fingerprints.mockResolvedValue(new Map())
    const collectionOf = await vectorCollectionResolver([{ vectorCollection: "" }])
    expect(collectionOf({ vectorCollection: "" })).toBeUndefined()
  })
})

describe("rowsGenerationKey", () => {
  it("changes when a row is added or a newer one replaces one", () => {
    const base = rowsGenerationKey("scope", [{ createdAt: 1 }, { createdAt: 5 }])
    expect(base).toBe("scope:2:5")
    expect(
      rowsGenerationKey("scope", [{ createdAt: 1 }, { createdAt: 5 }, { createdAt: 2 }])
    ).not.toBe(base)
    expect(rowsGenerationKey("scope", [{ createdAt: 1 }, { createdAt: 9 }])).not.toBe(base)
    expect(rowsGenerationKey("other", [{ createdAt: 1 }, { createdAt: 5 }])).not.toBe(base)
    expect(rowsGenerationKey("scope", [])).toBe("scope:0:0")
  })
})
