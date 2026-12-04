---
"cognia-next": patch
---

Production deployments: a Compose production stack now refuses to start while any image it runs is a tag such as `:latest` rather than a digest, naming each one. A self-hosted update source set in `.env` reaches the server as well as its deploy agent, the Kubernetes deploy agent's role grants everything deploys, rollbacks and restores need, and the Ops Controller keeps recording an agent's result until its database takes it instead of holding the target's queue.
