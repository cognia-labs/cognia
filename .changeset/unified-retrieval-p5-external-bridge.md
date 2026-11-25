---
"cognia-next": major
---

External MCP clients can search and read through the External Bridge again, with the same five tools an in-app agent has: `retrieval_search`, `retrieval_list_sources`, `retrieval_read_outline`, `retrieval_read` and `retrieval_locate`. Each retrieval domain has its own scope:

- `retrieval:code` searches the Code Graph of a workspace root granted to the client (symbols and Markdown sections). On by default.
- `retrieval:project` searches the knowledge files of the workspace that root belongs to. On by default.
- `retrieval:kb` searches your knowledge bases, or the ones the client names. Only sources whose access rule makes them public to MCP clients are readable. Off by default.
- `retrieval:twin` searches the twin the client names, and always returns the redacted text. Off by default.

Code and project retrieval follow the roots you grant under Settings → External Bridge → Workspace access: without a granted root they reach nothing. A search that asks for domains the client was not granted runs over the granted ones and lists the others as not granted; it is refused only when none is granted. A code hit cites its file and lines, and the client reads the file with `workspace_read`.

A fresh install now starts with `retrieval:code` and `retrieval:project` enabled instead of no scope at all. The bridge itself stays off until you enable it.
