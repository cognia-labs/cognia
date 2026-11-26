---
"cognia-next": patch
---

The Workflow Executor and Academic Research agent modes can search your documents again on the AI SDK runtime. Their tool lists still named `rag_search`, a tool that no longer exists, and on that runtime a mode's tool list filters module tools too, so a turn in either mode was not offered `retrieval_search`. They now list `retrieval_search`, and the Academic Research prompt describes it.
