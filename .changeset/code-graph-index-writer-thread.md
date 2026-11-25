---
"cognia-next": patch
---

Building a repository's code index no longer slows down agent sessions. Code Graph now walks, parses and writes the index on its own thread, so the process that serves your sessions stays responsive while a large repository is indexed. This holds on the desktop, in the CLI and on a headless Host.

A repository is now indexed once, however many sessions and processes use it. Code search and every session's `codegraph_*` tools share one index per repository in each process. When the desktop, a CLI and an external agent's tool bridge open the same repository, one of them builds the index and the others wait for it instead of building their own copy. While the first build runs, the `codegraph_*` tools answer that the index is still being built, as code search already did, instead of waiting until the tool call times out.
