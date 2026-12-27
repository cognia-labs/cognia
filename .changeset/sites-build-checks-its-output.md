---
"cognia-next": patch
---

A Sites build now refuses a Worker that still imports another file, a build output with symlinks and a missing entry file, and says which file it is, instead of saving a version that Cloudflare rejects at upload. Two edits of the same file count as different sources. Saving a Site's environment keeps exactly the secret values that the editor showed, also when you open an older revision.
