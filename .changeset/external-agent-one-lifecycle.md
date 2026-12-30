---
"cognia-next": minor
---

External agents: switching an agent between a server and a program on this device now replaces its whole connection, including saved keys, and survives a restart. Adding, enabling, renaming, reconnecting and deleting an agent follow one path: a rename no longer reconnects, a switched-off agent takes no connection slot, and an agent that could not connect says so. Deleting an agent starts its cleanup only once the deletion is saved, and cleanup that did not finish is listed with its reason and a retry. The engine list checks each engine once, no longer calls a server or an installed DeepSeek Harness tested or missing without having looked, and shows how to install each engine and whether it can continue a closed session.
