---
"cognia-next": patch
---

The app no longer stalls while it saves the model catalog. The catalog is written in small batches that let other saves through, and a first start writes it once instead of twice, so plugins are ready about twice as fast on a new profile.
