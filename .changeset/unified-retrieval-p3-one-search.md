---
"cognia-next": minor
---

Workspace knowledge, agent knowledge bases and Digital Twins are now searched the same way. Each turn, the workspace's knowledge files and the agent's knowledge bases are ranked together and sent as one "Retrieved knowledge" section. Settings → Retrieval has a new Budget block that sets how many excerpts that section holds and how many tokens it may take. The shared budget starts at 8 excerpts and 4,000 tokens.

Search always uses keyword matching. It adds vector matching once you configure an embedding model, and uses the reranker and query expansion you chose on the Retrieval page. Without an embedding model, a twin still answers from its own material, matched by keyword. Twin excerpts are always the redacted text.

These settings are gone, because the shared configuration replaces them:

- the workspace knowledge "Retrieval strategy" and Top K;
- the knowledge-base retrieval strategy, per-base Top K and token budget;
- the twin's hybrid search switch and keyword weight.

Each domain keeps its own on/off switch. Twins keep their per-character Top K. The workflow knowledge retrieval node no longer needs an embedding model to run.
