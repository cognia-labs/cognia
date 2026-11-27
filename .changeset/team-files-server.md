---
"cognia-next": minor
---

Team files on the collaboration server (ADR-0262 S3): a workspace can keep shared files with full version history. Folders follow from paths and move as one rename. Every save names the version it replaces, so two people saving at once produce one new version and one conflict that can be resolved without re-sending the bytes. Trash keeps files for 30 days, a run can pin the exact version it read, and workspace Maintainers set a storage quota and how many versions or days of history to keep. Access tokens for CI and Runners always expire and are limited by their issuer's current role. Organizations can switch team files off or cap the size of one file in their file-sharing policy. Deployments enable it with `COLLAB_TEAM_FILES_ENABLED` (off by default) and set the file size and quota limits in the Compose stack.
