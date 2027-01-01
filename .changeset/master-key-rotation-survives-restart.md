---
"cognia-next": patch
---

Self-hosted server: the master key is rotated by the running server, which checks that the next start can open the secret store and undoes the rotation otherwise. The command line refuses to rotate beside a running server.
