import { defineHostModule } from "@/lib/modules/define"

// The desktop pet (ADR-0273): a figure on the desktop backed by a Character.
// Its runtime mounts from `components/pet/module.ui.ts` (`effects`), and
// Settings → Pet is the section that manifest declares: the pet has no page
// or rail destination of its own.
export default defineHostModule({
  id: "pet",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  // The figure and card windows' routes and the settings section are the pet's, and so
  // are its data files: only the pet reads them (ADR-0250 M2).
  owns: [
    "app/(window)/pet-overlay/",
    "app/(window)/pet-card/",
    "components/settings/pet/",
    "lib/db/pet.ts",
    "lib/db/pet-media-packs.ts",
    "lib/db/pet-sprite-packs.ts",
    // The figure and card windows' native commands; the shared show and
    // reveal commands are the platform's (`lib/tauri/overlay-windows.ts`).
    "lib/tauri/pet-window.ts",
    "lib/tauri/pet-card-window.ts",
  ],
  // G4 checks this equals what it imports. The pet conversation is a chat
  // session (ADR-0273 §2): it starts, renames, pins, focuses and deletes it
  // through chat's writers, and picks an existing agent with chat's picker.
  // It dictates with the person's speech settings and microphone capture.
  // Its offers to watch a topic come from what its Character may recall.
  // `action.pet.deliver` registers with the workflow engine.
  // The activity tray lists the island's rows; the tray icon carries the unread
  // dot while the figure is hidden.
  dependsOn: ["chat", "island", "memory", "speech", "tray", "workflow"],
  // The engine behind the card's dictation; without it the card says so.
  requires: ["speech?"],
  // Its appearance files (Live2D model files, Sprite atlases, Media Packs) in
  // a stream backup, for the kernel's backup writer and restorer.
  // And what a row of its own messages does in the transcript.
  provides: [
    { port: "pet-assets-backup", load: () => import("./backup/port") },
    { port: "pet-companion", load: () => import("./companion-port") },
  ],
  // What other modules use: whether the pet can run here (plugins, the tray),
  // its preferences, the links to its settings (glance, ⌘K, the title bar, the
  // phone's Me tab), its command ids (the shortcut sheet), leaving it a message
  // (plugins), do not disturb, and
  // the paired-phone client.
  api: [
    "components/pet/pet-conversation-clear-dialog.tsx",
    // What the pet says on its own, for the assistant's readiness sheet.
    "components/pet/pet-pushes-summary.tsx",
    "lib/pet/access/availability.ts",
    "lib/pet/command-ids.ts",
    "lib/pet/delivery/live.ts",
    "lib/pet/dnd.ts",
    "lib/pet/remote/client.ts",
    "lib/pet/settings.ts",
    "lib/pet/settings-panes.ts",
  ],
  // The pet's preferences; only `lib/pet/settings-sync.ts` writes them, and
  // the Pet section reviews them.
  settings: { keys: ["petSettings"] },
  // Every live `pet*` table. Another module that reads one directly is a
  // `tableAccess` entry in the module baseline (ADR-0250 §14, G4).
  tables: [
    "petCharacterBindings",
    "petMediaPackFiles",
    "petMediaPacks",
    "petModelFiles",
    "petModels",
    "petSpritePacks",
    "petState",
  ],
  slashCommands: [
    {
      // Desktop-app only, like the pet itself. It stays listed on every host
      // and answers honestly where the pet cannot run.
      name: "pet",
      description: "Check on the desktop pet, bring it back, or set do not disturb.",
      category: "system",
      argumentHint: "<status | show | dnd [30m | 1h | 2h | 4h | off]>",
      argumentOptions: ["status", "show", "dnd"],
      load: () => import("./slash-command"),
    },
  ],
  // The agent's pet tools (`./agent-tools.ts`), offered on the desktop once the
  // user turns pet tools on. `pet_show` asks, because it raises an
  // always-on-top window and switches the pet on (a summon enables). An
  // explicit user rule overrides either way. `pet_deliver` leaves a message in
  // the pet conversation and needs no approval: it is shown under its source,
  // limited per day, and the person can stop it. Neither honours a cancel signal.
  tools: {
    when: { hosts: ["desktop"], selfInvoke: "pet" },
    declare: {
      pet_show: { consent: "ask", effect: "write", cancellable: false },
      pet_deliver: { consent: "allow", effect: "write", cancellable: false },
    },
    load: () => import("./agent-tools"),
  },
  // What was delivered into the pet conversation, as quoted data for its turns.
  context: { load: () => import("./context") },
  // `action.pet.deliver`.
  workflowNodes: { load: () => import("./workflow-nodes") },
  // Its sprite-hatch prompt, for the Prompt Center.
  prompts: () => import("./prompts"),
  messages: "pet",
})
