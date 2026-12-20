---
paths:
  - "lib/*/module.ts"
  - "components/*/module.ui.ts"
  - "lib/modules/**"
  - "types/modules/**"
  - "lib/runtime/topics.ts"
  - "lib/ai/agent/execution/contributions/**"
  - "scripts/build/gen-module-registry.mjs"
  - "scripts/gates/check-modules.mjs"
  - "scripts/gates/module-ownership.json"
  - "scripts/gates/modules-baseline.json"
  - "scripts/gates/baseline-exceptions/**"
---

# Module manifests (ADR-0250 §14)

Before changing a manifest, a port, a topic or the module kernel, read `docs/development/MODULES.md`. The types in `lib/modules/manifest-types.ts` are the source of truth for every field; `scripts/gates/check-modules.mjs` defines gates G1–G8.

- A contribution (settings section, search provider, slash command, nav entry, agent tool, context section, prompt, built-in skill, runtime, task executor, sync handler, write command, plugin API, workflow node, built-in seed, slot, effect) goes in the owning module's manifest, never into a central registry file. `settingsSections`, `slots` and `effects` belong to the UI manifest (`components/<id>/module.ui.ts`); the rest to the host manifest (`lib/<id>/module.ts`).
- Cross-module imports reach only files the target lists as `api`, or `types/**` for a type-only import; a value read from `types/<id>/` depends on `<id>`. Needing another module's internal file means listing it as that module's `api`, not baselining the import.
- `types/**` holds types and constants: it reads runtime values only from `types/**` and packages, and a port contract imports no module or shell code.
- `dependsOn`, `tables` and `settings.keys` must match what the module's files actually import and touch.
- `module-ownership.json` and `modules-baseline.json` only shrink. A new row, cycle member, module or vendor branch needs a record under `scripts/gates/baseline-exceptions/`.
- Run `pnpm audit:modules` after any change here.
