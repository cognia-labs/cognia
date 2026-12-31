import { defineHostModule } from "@/lib/modules/define"

// Attention Radar (ADR-0060): the periodic info-diet report over what the user
// captured and read. Its report is a Settings section contributed from
// `components/radar/module.ui.ts` (ADR-0250 §14).
export default defineHostModule({
  id: "radar",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  // The report runs as a scheduled task and links its runs' artifacts
  // (scheduler); the twin's model call writes it; external personal signals
  // come from opted-in integrations; its section holds the capture sources it
  // reads (capture).
  dependsOn: ["capture", "integrations", "scheduler", "twin"],
  tables: ["radarReports"],
  // The report store: only the radar reads and writes it (ADR-0250 M2). The
  // pet's console read it too until ADR-0273 deleted that console.
  owns: ["lib/db/radar-reports.ts"],
  // Needs me lists the open suggestions and decides them with the same card.
  // Its readiness sheet and the personal sources' settings show what the
  // schedule does and what a report last read.
  api: [
    "components/radar/radar-news-preview.tsx",
    "components/radar/radar-schedule-status.tsx",
    "components/radar/radar-suggestions.tsx",
    "components/radar/source-last-read.tsx",
    "lib/radar/briefing-link.ts",
    "lib/radar/paired-suggestions.ts",
    "lib/radar/source-reads.ts",
    "lib/radar/suggestions.ts",
  ],
  // A paired device's view of the open suggestions, and its person's decision.
  hostWriteCommands: {
    commands: ["radar_suggestion_list", "radar_suggestion_get", "radar_suggestion_decide"],
    load: () => import("./host-writes"),
  },
  // The report's system prompt, for the Prompt Center.
  prompts: () => import("./prompts"),
  messages: "radar",
})
