---
"cognia-next": major
---

Agents now search and read everything through five retrieval tools: `retrieval_search`, `retrieval_list_sources`, `retrieval_read_outline`, `retrieval_read` and `retrieval_locate`. One `retrieval_search` call ranks workspace knowledge, the agent's knowledge bases, its Digital Twin and the session's repository together; the reading tools open a hit or a source in workspace files, knowledge bases and twin fragments, under one reading budget per run. A twin hit is always the redacted fragment.

The repository is now a retrieval domain. Code Graph also indexes the repository's Markdown, one entry per heading, so a code search returns functions, classes and documentation sections together. Code is searched only when the agent asks, never added to the prompt by itself. Code hits are read with `codegraph_node`.

Code Graph is now on by default, on the desktop as in the CLI. CLI `/review` asks the agent to check the blast radius with `codegraph_impact` only when Code Graph is on.

Removed, with no replacement under the old names:

- the `knowledge_list_documents`, `knowledge_read_outline`, `knowledge_read_original` and `knowledge_locate` tools (use the `retrieval_*` tools);
- `codegraph_search`, `codegraph_context` and `codegraph_explore` (use `retrieval_search` with the `code` domain, then `codegraph_node`, `codegraph_callers`, `codegraph_callees` and `codegraph_impact`).

Prompts, agent configurations and hooks that name the removed tools need updating.
