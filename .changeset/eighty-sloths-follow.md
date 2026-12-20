---
"cognia-next": patch
---

The CLI now advertises the subagents it can actually run, including general-purpose. File tools reject invalid Base64 before touching the destination and delete empty directories without requiring recursive access.

Language tools preserve named request parameters when no cancellation token is supplied, so TypeScript and clangd can resolve symbols, references, renames and formatting requests.

Desktop chat can provision its managed workspace under the app-local data directory when no project folder is selected.
