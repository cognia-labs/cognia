---
"cognia-next": major
---

Long-term memory joins the shared retrieval search. A workflow `retrieval.search` step can now search the **Long-term memory** domain: your personal memories plus the run workspace's project records, read as the run under its trigger's memory policy. You can narrow it to one character and to memory types. Memory keeps its own ranking (recency, source trust, belief, as-of history), and when a step searches several domains its hits are merged with theirs.

BREAKING CHANGE: the `action.memory.recall` workflow node is removed. A workflow that still uses it reports the node as retired; replace it with `retrieval.search` and select the Long-term memory domain.

BREAKING CHANGE: Memory's own **LLM rerank** switch and its rerank prompt are removed. Memory recall now reranks only when reranking is turned on in Settings → Retrieval, with the same reranker every other domain uses. Changing the embedding model or vector backend there now also rebuilds the memory vectors.

Agent conversations are unchanged: memory still reaches the agent through its own prompt section, and the agent's `retrieval_search` tool and the External Bridge do not search memory.
