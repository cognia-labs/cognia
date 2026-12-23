---
name: concurrent-tree-safety
description: Protocol for working in this repo when other Claude/Codex/agent sessions share the same working tree or branch. Use at the start of any session where concurrent work is plausible, before any git stage/commit/reset/branch operation, and immediately after discovering your edits were reverted or files you didn't touch are staged. Every rule here comes from a real incident.
---

# Concurrent-tree safety

Several agent sessions share this working tree and its index. `AGENTS.md`
working rule 8 lists what is banned. This skill says how to commit, check and
recover inside those limits.

## Rules

1. **Commit by path, never through the shared index.** `git add <mine> &&
   git commit` commits everything staged, including what another session
   staged. Name the paths on the commit itself, or use a private index (below).
   Never `git add .`, `-A`, `-u`, a directory, or `git commit -a`.
2. **Look before each commit.** Run `git status --short -- <your paths>`,
   `git diff --cached --name-only` and `git rev-parse --abbrev-ref HEAD`. A
   concurrent session has renamed the live branch before. Leave other sessions'
   staged entries alone: unstaging them destroys their work.
3. **Check the commit afterwards.** Compare `git show --name-only --format= HEAD`
   with your path list. lint-staged 17.6+ stages tracked files that change while
   its tasks run. `scripts/dev/lint-staged-guarded.mjs` takes them back and
   warns, but check anyway and repair what got in.
4. **Commit early.** Uncommitted edits are what clobbers destroy. When the user
   has asked for commits, commit each finished phase.
5. **No tree-wide operations.** No stash, tree-wide checkout or restore, hard
   reset, clean, rebase, merge, revert or branch switch. For a clean view use
   `git show HEAD:<path>` or a worktree outside this checkout.
6. **Recheck your files after anything slow.** After a test run, build or
   subagent fan-out, diff the files you edited. Tracked edits have been reverted
   mid-session more than once.
7. **Undo your own edit, not the file.** Never restore a whole-file backup over a
   file others may edit. Reverse the hunk you made.
8. **Shared counters and hotspots.** i18n sources under
   `i18n/messages/{en,zh-CN}/` are edited by almost every UI task: commit your
   keys with the feature, and check `git log -p -- <file>` before re-adding keys
   that vanished. Schema versions get taken by other sessions: claim one through
   `dexie-migration`.

## Commit

Check whether a file you are about to commit also holds someone else's edits:
read its whole `git diff`, not only the part you remember writing.

**Every path is entirely yours, all already tracked:**

```bash
git commit --only -F msg.txt -- path/a.ts path/a.test.ts
```

**New files, or another session has staged entries:** use a private index. Write
the paths to a file first. In zsh an unquoted variable holding several paths is
one word.

```bash
T=$(mktemp -u /tmp/commit-idx.XXXXXX)
GIT_INDEX_FILE=$T git read-tree HEAD
GIT_INDEX_FILE=$T git add -- $(cat paths.txt)
GIT_INDEX_FILE=$T git commit -F msg.txt          # hooks run normally
diff <(sort paths.txt) <(git show --name-only --format= HEAD | sort)
git reset -q HEAD -- $(cat paths.txt)            # clears the staged reverts the shared index now shows
```

Skip that last reset for a path another session had staged. It would drop their
entry.

**Only some hunks of a file are yours:** build the blob from the committed
version plus your change (`git show HEAD:<path>` → edit →
`git hash-object -w --stdin`), then
`GIT_INDEX_FILE=$T git update-index --cacheinfo 100644,<blob>,<path>` instead of
`git add`.

"cannot lock ref 'HEAD'" means another commit landed during your hook and nothing
was committed. Run `read-tree` on the new HEAD and retry.

## Repair a commit that swept in other files

Only for a local, unpushed commit that is still HEAD. Record the swept files'
blobs from it first, then rebuild it without touching the working tree or the
shared index:

```bash
GIT_INDEX_FILE=$T git read-tree HEAD
GIT_INDEX_FILE=$T git update-index --cacheinfo <mode>,<blob in HEAD~1>,<swept path>   # --force-remove for a file new in HEAD
NEW=$(git commit-tree $(GIT_INDEX_FILE=$T git write-tree) -p HEAD~1 -F msg.txt)
git update-ref refs/heads/<branch> $NEW <old HEAD>   # compare-and-swap
```

Then check the other session's file: its working-tree content must be intact. If
it had been staged, put that back with
`git update-index --cacheinfo <mode>,<blob from the swept commit>,<path>`.

If someone has already committed on top, don't rewrite. Add a commit that sets
the swept paths back to the parent's blobs.

## Recover lost edits

- **Your edit disappeared.** `git log --oneline -- <file>` and
  `git diff HEAD -- <file>` show who moved it. Re-apply from this session's
  context, not from memory of what the file looked like.
- **Your commit landed on the wrong branch.** Tell the user. Moving it needs a
  branch operation that affects every session here.
- **Before any salvage**, `git tag backup/<topic>` so the salvage cannot lose
  state.
