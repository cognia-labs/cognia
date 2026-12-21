---
"cognia-next": patch
---

Eliminate false-positive PII blocks on Git SSH remotes, software version numbers, ticket/release tags, 18-digit Snowflake/Feishu IDs, code constants, and localhost dev DSNs across both `@cognia/redact` and Rust `cognia-net`, and export secret-only `hasNoLeakingSecrets`/`redactSecrets` helpers.
