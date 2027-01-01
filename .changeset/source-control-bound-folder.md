---
"cognia-next": patch
---

Source Control no longer calls the workspace's own repository "picked by hand", and the project overview no longer reads it over and over. Both compared the workspace's folder with the repository's path as Git spells it, which ends in a slash and differs for a folder inside a repository.
