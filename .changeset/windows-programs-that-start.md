---
"cognia-next": patch
---

On Windows, plugins with a Node runtime start, their background processes get a port, the tools they run open network connections, and a restored plugin no longer leaves its old files until the next start.
