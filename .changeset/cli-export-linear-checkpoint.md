---
"cognia-next": patch
---

CLI `/export jsonl` and `/export json` now write the provider conversation once, expanded in full on the last checkpoint, instead of repeating it on every reply, so an export grows linearly with the session (an 800-turn session drops from about 180 MB to under 1 MB). The `/export` notices follow the CLI language setting.
