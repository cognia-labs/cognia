---
"cognia-next": minor
---

Plugin API: reading messages supports `afterId` and `beforeId` and reads only that page, a failed read or delete rejects instead of looking like an empty or deleted conversation, messages keep the metadata and attachments a plugin sends, vector collections use the requested dimensions and return a name the other calls accept, and Dexie callbacks receive `this`. Pinecone, Qdrant, Weaviate and Milvus knowledge stores can be opened again. `includeDeleted` and `skipProcessing`, which never did anything, are gone from the types.
