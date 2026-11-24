import { prompts } from "./prompts"

describe("retrieval prompt contributions", () => {
  it("lists the reranker prompts once each", () => {
    expect(prompts.map((prompt) => prompt.id)).toEqual([
      "retrieval.rerank",
      "retrieval.rerank-request",
    ])
  })

  it("files them under the knowledge group", () => {
    expect(prompts.every((prompt) => prompt.group === "knowledge")).toBe(true)
  })
})
