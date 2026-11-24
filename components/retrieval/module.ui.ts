import { defineUiModule } from "@/lib/modules/define"

// The retrieval module's UI layer (ADR-0250 §14). Its host layer is
// `lib/retrieval/module.ts`. The 检索 section holds the embedding model,
// vector store, reranker and query expansion every retrieval domain shares.
export default defineUiModule({
  id: "retrieval",
  settingsSections: [
    {
      id: "retrieval",
      group: "capabilities",
      icon: "Search",
      label: "retrieval.settingsSection.label",
      description: "retrieval.settingsSection.description",
      after: "memory",
      keywords: [
        "retrieval",
        "rag",
        "embedding",
        "embeddings",
        "vector",
        "vector store",
        "qdrant",
        "pinecone",
        "weaviate",
        "milvus",
        "chroma",
        "rerank",
        "reranker",
        "query expansion",
        "hyde",
        "knowledge",
        "检索",
        "向量",
        "向量模型",
        "嵌入",
        "向量库",
        "重排",
        "查询扩展",
        "知识库",
      ],
      load: () => import("./retrieval-settings-section"),
    },
  ],
})
