import { defineHostModule } from "@/lib/modules/define"

// Session presets (ADR-0250 §14): reusable session-configuration templates
// and the built-in catalog. A kernel member; the `promptPresets` table and its
// CRUD stay in the data layer (`lib/db/prompt-presets.ts`).
export default defineHostModule({
  id: "presets",
  kind: "kernel",
  stage: "kernel",
  // The built-in presets the data layer seeds at boot (ADR-0250 §14
  // `builtinSeeds`), so the data layer never imports this catalog.
  builtinSeeds: { load: () => import("./seed") },
})
