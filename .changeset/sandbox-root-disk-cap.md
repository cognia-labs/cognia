---
"cognia-next": patch
---

Project containers on Docker now get their size class's root disk limit where the host's storage driver can enforce it (overlay2 on xfs with project quotas, btrfs, zfs). The sandbox details say whether the limit is enforced, so a host on Docker's default containerd image store, which ignores the limit, no longer looks capped. Workspace capacity is shown for reference.
