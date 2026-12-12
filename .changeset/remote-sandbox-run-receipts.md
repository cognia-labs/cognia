---
"cognia-next": minor
---

Agent runs in a remote sandbox now leave the same receipt as local ones: the size class and lifetime they were held to, whether they joined a kept instance, and how they ended. On Kubernetes the receipt names an eviction, a drain, a lifetime deadline or an out-of-memory kill from the Pod's status, and, where the cluster runs metrics-server, the run's peak memory and CPU time.
