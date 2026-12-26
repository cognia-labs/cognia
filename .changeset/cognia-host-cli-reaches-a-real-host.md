---
"cognia-next": patch
---

`cognia` CLI: the `cognia host` commands connect to a Host on macOS again, `host events` no longer counts control messages and can follow channels outside the default set, `--paginate` also covers commands that return either a page or a plain list, `logs tail --follow` shows every record, `--quiet` and `--no-color` apply everywhere, a closed pipe no longer ends in a panic, and `cognia open` refuses a `--text`, `--url` or `--files` the chosen surface would ignore.
