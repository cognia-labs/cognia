---
"cognia-next": minor
---

Local sandboxes no longer overcommit the machine: each start takes a share of the Docker host's CPU and memory (what `docker info` reports, less what the Host keeps for itself, or a budget the deployment states) before anything is prepared, and waits in the visible queue when the machine is full. A persistent workspace runtime serves at most four sessions at once; a fifth waits for one to end. Containers a previous Host process left running are counted after a restart.
