---
"cognia-next": patch
---

Eliminate false-positive PII blocks on Git SSH remotes, anonymized noreply emails, software version numbers, ticket/release tags, 18-digit Snowflake/Feishu IDs, and ordinary code constants across both `@cognia/redact` and Rust `cognia-net`, and export secret-only `hasNoLeakingSecrets`/`redactSecrets` helpers.
