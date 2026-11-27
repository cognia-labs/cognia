---
"cognia-next": major
---

`cognia-agent files` now reads and writes a workspace's team files on the collaboration server from any machine, with no Host: `ls`, `stat`, `versions`, `upload` (files or directories, on top of the current version, `--force` / `--if-absent`, resumable), `download` (a file, an older version or a folder, resumable and checked against SHA-256), `cat`, `mv`, `rm`, `restore` and `token issue|list|revoke`, addressed as `team:WORKSPACE/PATH`, with `--json` and stable exit codes. CI uses a workspace-scoped access token (`COGNIA_TEAM_FILES_TOKEN` or `--token-file`), and `cognia-agent logto login --device` signs in to a self-hosted Logto from a machine with no browser. Breaking: the Host's local Files library commands moved from `cognia-agent files library-*` to `cognia-agent files host library-*`.
