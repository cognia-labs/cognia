---
"cognia-next": minor
---

`cognia-agent` acts only on a line it fully understood: `--muted 0` no longer turns a field on, `files rm a b` and `files restore --id` without a value are refused instead of doing something else, and a mistyped flag is named before anything is sent. A download or JSON answer that is cut short is a failure and leaves the existing file alone, large answers are written as they arrive, and `api call --all --jsonl` prints each row as its page comes in. `--json` and `--help` now work the same on every command, `auth status` and `config` answer in JSON, and `cognia-agent completions bash|zsh` completes commands, fields and values. `api call --all` follows the Files library lists, reports the end state of the whole list and gives each page its own `--timeout`; `--wait` keeps the operation id when it cannot read a running operation; request templates hold only the fields a call needs, and media commands can be checked offline.
