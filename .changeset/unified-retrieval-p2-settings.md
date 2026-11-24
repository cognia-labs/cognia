---
"cognia-next": minor
---

Retrieval now has one settings page, Settings → Retrieval. It holds the embedding model, the vector store, reranking and query expansion that workspace knowledge, agent knowledge bases, Digital Twins and Memory all share. API keys are kept only in the system keyring. You can pick the rerank and expansion models from any provider you have configured.

Knowledge no longer needs an embedding model before you can add it. Workspace files, knowledge-base imports and twin sources are always indexed for keyword search. Vectors are added once you configure an embedding model and a vector store. When you change the model or the store, every existing index is rebuilt in the background. The knowledge-base manager no longer refuses imports when no vector backend is set up. The workflow `knowledge.embed` node embeds in batches and checks every chunk for personal data before sending it.

Background ingest for a twin now always runs. The twin worker switch now turns only style and playbook distillation on or off.

Two settings are gone, because there is now one shared model:

- the per-twin embedding override;
- Memory's choice between following the Twin backend and a custom backend.
