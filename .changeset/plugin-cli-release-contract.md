---
"cognia-next": patch
---

Align the Rust plugin-author CLI (`cognia`) release contract between `.github/workflows/release.yml` and `src-tauri/src/cli_bridge/download.rs` by building and publishing all 5 prebuilt target tarballs plus `checksums.txt`, and rejecting unshipped platforms with clear build-from-source guidance (R01).
