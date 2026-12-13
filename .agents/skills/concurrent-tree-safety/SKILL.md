---
name: concurrent-tree-safety
description: Protocol for working in this repo when other Claude/Codex/agent sessions share the same working tree or branch. Use at the start of any session where concurrent work is plausible, before any git stage/commit/reset/branch operation, and immediately after discovering your edits were reverted or files you didn't touch are staged. Every rule here comes from a real incident.
---

# Concurrent-Tree Safety Protocol

Multiple agent sessions routinely share this working tree. Each rule below
prevented — or would have prevented — a recorded incident.

## Hard rules

1. **Pathspec-only staging.** Never `git add -A`, `git add .`, or
   `git commit -a`. Stage exactly your files:
   `rtk git add path/a.ts path/b.test.ts && rtk git commit -m "..." `
   (Incident: a concurrent agent's `git add -A` staged 40 unrelated files
   into someone else's commit; recovery required `git reset` + re-adding
   only-mine.)

2. **Verify identity before every commit, and the result after it.**
   Immediately before committing, run `rtk git status` and
   `git rev-parse --abbrev-ref HEAD`:
   - Branch name is what you expect (incident: a concurrent agent *renamed*
     the live branch mid-session; fix was `git branch -f`).
   - If another session has files staged, do not unstage them (that destroys
     their staging) and do not commit through the shared index: use the
     private-index commit below.
   - After the commit, compare `git show --name-only --format= HEAD` with your
     own path list. lint-staged 17.6+ stages every tracked file whose unstaged
     diff changes while its tasks run (lint-staged#1854, #1865), so files other
     sessions' processes rewrote during the hook rode into commits many times,
     even with `--only` and with a private index. Since 2026-12-13 the hook
     runs it through `scripts/dev/lint-staged-guarded.mjs`, which unstages
     every path the commit had not staged and prints a warning naming it. Keep
     checking anyway; if anything foreign got in, repair it (below).

3. **Commit in phases, early.** Finish a phase → commit it with pathspecs.
   Long-lived uncommitted edits are what clobbers destroy.

4. **No destructive tree ops while shared.** `git reset --hard`,
   `git checkout -- .`, `git stash` (it stashes EVERYONE's edits), branch
   deletion, and `lint-staged`-triggered stashes all hit concurrent work.
   If you must run one, snapshot first: `git tag backup/<topic>-<step>`.

5. **Re-verify after long operations.** After any multi-minute operation
   (test suite, build, subagent fan-out), diff-check the files YOU edited
   this session — concurrent processes have reverted tracked edits
   mid-session more than once. New files survive clobbers better than edits
   to tracked files; when designing a change, prefer new modules over broad
   in-place rewrites if concurrency is active.

6. **i18n messages are a shared hotspot.** The split sources under
   `i18n/messages/{en,zh-CN}/` and the generated aggregates are touched by
   almost every UI task; concurrent commits have swept others' keys. Add your
   keys to the split sources, regenerate with `pnpm i18n:build`, commit them
   with your feature files promptly, and if your keys vanish, check
   `git log -p --` on the messages files before re-adding.

7. **Schema versions are claims, not facts.** Dexie versions and similar
   monotonic counters get taken by concurrent branches (v66, v69 were both
   lost this way). Use the `dexie-migration` skill's claim procedure.

## Commit procedure

Write your paths to a file first (`paths.txt`); in zsh an unquoted variable
holding several paths is one word.

```bash
T=/tmp/my-commit.idx
GIT_INDEX_FILE=$T git read-tree HEAD
GIT_INDEX_FILE=$T git add -- $(cat paths.txt)    # new files too
GIT_INDEX_FILE=$T git commit -F msg.txt          # hooks run normally
diff <(sort paths.txt) <(git show --name-only --format= HEAD | sort)
git reset -q HEAD -- $(cat paths.txt)            # shared index stops showing your paths as staged reverts
```

Only some hunks of a file are yours (another session also edited it): build
the blob from the index version plus your change
(`git show :<path>` → edit → `git hash-object -w --stdin`), then
`GIT_INDEX_FILE=$T git update-index --cacheinfo 100644,<blob>,<path>` instead
of `git add`.

A foreign commit landing during your hook makes git refuse with
"cannot lock ref 'HEAD'"; nothing was committed, so `read-tree` the new HEAD
and retry.

**Repairing a swept commit** (local, unpushed): record the swept files' blobs
from the commit first, then rebuild the commit without touching the working
tree or the shared index:

```bash
GIT_INDEX_FILE=$T git read-tree HEAD
GIT_INDEX_FILE=$T git update-index --cacheinfo <mode>,<blob in HEAD~1>,<swept path>   # or --force-remove for a file new in HEAD
NEW=$(git commit-tree $(GIT_INDEX_FILE=$T git write-tree) -p HEAD~1 -F msg.txt)
git update-ref refs/heads/<branch> $NEW <old HEAD>   # compare-and-swap
```

Afterwards check that the other session's file is as it was: working-tree
content intact, and if it had been staged, restore that staging with
`git update-index --cacheinfo <mode>,<blob from the swept commit>,<path>`.
If another session already committed on top of the swept commit, don't
rewrite: add a commit that sets the swept paths back to the parent's blobs.

## Recovery moves

- Edits reverted, file still tracked: `git log --oneline -- <file>` +
  `git diff HEAD -- <file>` to see who/what moved it; re-apply from your
  session context (you have the content), not from memory.
- Wrong-branch commit: `git branch -f <right> <sha>` /
  `git cherry-pick`, never rebase a branch a concurrent session may have
  checked out.
- Before any salvage: `git tag backup/pre-salvage` so the salvage itself
  can't lose state.
