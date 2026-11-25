---
"cognia-next": major
---

Workflows search through one node, **Search knowledge** (`retrieval.search`), which ranks workspace knowledge, knowledge bases, a twin and code together, the same way an agent's `retrieval_search` does. A step picks its domains: workspace knowledge and code are the run's own workspace (set a folder id when it has several), knowledge bases are the ones you pick, and the twin is the one you name. It returns each hit's whole text, score and citation, plus a `context` block an AI step can use as is. Twin hits are always the redacted text.

Knowledge bases keep their access rules: each source is checked by how the run was started and who started it, and a run reads the revisions its node pins or its deployment froze. A pinned revision that no longer exists fails the step.

Removed, with `retrieval.search` as the replacement: the **Retrieve knowledge** (`knowledge.retrieve`) and **Twin RAG** (`action.twin.rag`) nodes. Workflows that use them need the new node: the editor flags each old step and names `retrieval.search` as its replacement, and a run that reaches one stops with the same advice. The RAG FAQ and inbox triage templates now use the new node. A Dify Knowledge Retrieval import maps to it too; Dify's score threshold is not carried over and the import says so.
