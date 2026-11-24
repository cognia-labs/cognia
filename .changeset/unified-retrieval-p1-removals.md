---
"cognia-next": major
---

Remove the Code Wiki and its retrieval surface ahead of the unified retrieval kernel (ADR-0115 §12). The External Bridge no longer serves `wiki_search`, `wiki_read`, `rag_search`, the `cognia://wiki/…` resources or the `cognia-howto` / `cognia-architecture` prompts, and the `wiki:*` / `rag:*` scopes are gone: a fresh install grants no bridge scope, and saved grants of a removed scope are dropped when the bridge settings load. Settings → External Bridge loses its Wiki maintenance panel, the `wiki-rebuild` and `wiki-lint` scheduled task types are gone, and the local Code Wiki tables are dropped (schema v263). The code graph now runs on SQLite only: a corrupt or locked index is deleted and rebuilt once, and if it still cannot open, or no SQLite binding loads, the code-graph tools say the code domain is unavailable and why instead of falling back to a weaker in-memory index.
