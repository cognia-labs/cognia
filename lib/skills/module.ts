import { defineHostModule } from "@/lib/modules/define"

// Skills (ADR-0026, ADR-0250 §14): the skill library, the built-in catalog
// authored under `skills/built-in/`, and the skill editor. A kernel member;
// the `skills` table and its CRUD stay in the data layer (`lib/db/skills.ts`).
export default defineHostModule({
  id: "skills",
  kind: "kernel",
  stage: "kernel",
  // What the skills UI imports from modules: the editor and its themes, the
  // marketplace and recorder screens, and the plugin chrome they sit in.
  dependsOn: [
    "canvas",
    "chat",
    "editor",
    "editor-workbench",
    "plugin",
    "skill-marketplace",
    "skill-recorder",
    "theme",
    "vscode-compat",
  ],
  // The UI other modules embed: plugin skills, the effective skills of a
  // conversation, the recorder's state and the marketplace screen.
  api: [
    "components/skills/skill-marketplace.tsx",
    "hooks/skills/use-effective-skills.ts",
    "hooks/skills/use-plugin-skills.ts",
    "hooks/skills/use-skill-recorder.ts",
  ],
  // The skill editor's AI assistant prompts, for the Prompt Center.
  prompts: () => import("./prompts"),
  // The built-in skills the data layer seeds at boot (ADR-0250 §14
  // `builtinSeeds`), so the data layer never imports the catalog.
  builtinSeeds: { load: () => import("./builtin-seed") },
})
