---
"cognia-next": patch
---

Production deployments: with the sandbox pool on, a production Compose stack now refuses to start until an agent bundle image is set, instead of reporting ready while every dispatched run lost its Bash, Edit and Write tools. Set `COGNIA_SANDBOX_POOL_ENABLED=false` for a stack without sandboxes.
