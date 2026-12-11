---
"cognia-next": patch
---

Fix plugin registry sync writeback race and update-badge mismatches (M03): write projection fields via version-checked Dexie transactions (`patchPluginManifestProjection` / `appendPluginManifestWarning`) so stale syncs cannot overwrite newer manifests, and delegate badge checks to canonical `PluginUpdater` for ADR-0209 origin, semver, prerelease, and Open VSX parity.
