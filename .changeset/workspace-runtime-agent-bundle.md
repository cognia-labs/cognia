---
"cognia-next": patch
---

Self-hosted workspace runtimes can now run agents: a compose overlay and a Kubernetes patch stage the deployment's agent bundle into the runtime. A runtime without the agent's command now refuses it before starting, with a message pointing at the bundle, instead of a bare ENOENT, and its health check reports which bundle and commands it has.
