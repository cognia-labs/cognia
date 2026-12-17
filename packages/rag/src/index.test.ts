jest.mock("ai", () => {
  throw new Error("The retrieval kernel must load without the generation SDK")
})

import * as rag from "./index"

describe("rag package barrel", () => {
  it("re-exports the tokenizer helpers", () => {
    expect(rag.isCJKText("你好 world")).toBe(true)
    expect(rag.detectCJKLanguage("你好")).toBe("chinese")
  })

  it("re-exports the retrieval kernel and the safe embedding gateway", () => {
    expect(typeof rag.createRetrievalKernel).toBe("function")
    expect(typeof rag.createSafeEmbeddingGateway).toBe("function")
  })

  it("no longer exports the modules ADR-0115 §12 removed", () => {
    for (const name of [
      "LRUCache",
      "createEmptyRAGSearchMetadata",
      "RAGPipeline",
      "getSharedRAGRuntime",
      "findRelevantContent",
      "evaluateRAG",
      "addContextToChunks",
    ]) {
      expect(rag).not.toHaveProperty(name)
    }
  })
})
