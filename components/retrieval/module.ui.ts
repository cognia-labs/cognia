import { defineUiModule } from "@/lib/modules/define"

// UI manifest for the retrieval module (ADR-0250; host layer: `lib/retrieval/module.ts`).
// Registers the Settings -> Retrieval section for the shared embedding model,
// vector store, reranker, and query expansion configuration.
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
