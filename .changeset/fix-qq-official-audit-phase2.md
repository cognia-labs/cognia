---
"cognia-next": patch
---

Complete the remaining QQ Official Bot audit root-cause fixes: add a platform-neutral durable pre-ACK webhook ingress journal across Rust, companion contracts, and the QQ webhook transport (`QQ-04`); parallelize QQ chunk uploads with bounded concurrency and a target-scoped short-TTL `file_info` cache (`QQ-09`); support per-group 50-reply developer-admin opt-in (`QQ-02`), governed group-to-sender private replies (`im.reply_privately`, `QQ-03`), platform-neutral per-group fine-grained auto-speak control (`QQ-08`), operator-confirmed cross-app `union_group_openid` group linking (`QQ-12`), and an expanded live sandbox acceptance matrix (`QQ-10`).
