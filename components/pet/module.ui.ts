import { defineUiModule } from "@/lib/modules/define"

// The pet's UI layer (ADR-0250 §14). Its host layer is `lib/pet/module.ts`.
export default defineUiModule({
  id: "pet",
  // Under a conversation "Create with an agent" opened, the offer to import
  // the pet the agent hatched (`$hatch-pet`); `chat.footer` passes the
  // conversation as `context.sessionId`.
  slots: {
    "chat.footer": () => import("./hatch-import-offer"),
  },
  settingsSections: [
    {
      id: "pet",
      group: "appearance",
      icon: "PawPrint",
      label: "pet.settingsSection.label",
      description: "pet.settingsSection.description",
      after: "discover",
      // A list-and-detail section (ADR-0273 §13): it owns its scroll, a
      // header band over the rail and the pane.
      layout: "fill",
      // The pet runs only in the desktop shell. A paired phone or browser
      // shows the desktop's pet from this same section (ADR-0273 §12), so off
      // the desktop it is offered only while the paired host advertises
      // `pet_get`.
      hostOperation: "pet_get",
      keywords: [
        "pet",
        "desktop pet",
        "mascot",
        "skin",
        "live2d",
        "sprite",
        "do not disturb",
        "click-through",
        "agent",
        "conversation",
        "桌宠",
        "立绘",
        "皮肤",
        "勿扰",
        "鼠标穿透",
        "对话",
      ],
      load: () => import("@/components/settings/pet/pet-section"),
    },
  ],
  effects: [
    // The pet's main-window runtime: the settings follower, its commands, the
    // figure window's lifecycle and the bridge that feeds the figure. Mounted
    // in every window by `ModuleEffectsHost`; it acts only in the main one.
    { name: "pet-mount", load: () => import("./pet-mount") },
    // Publishes `pet.status` for the tray menu and plugins (`ctx.pet`), which
    // read the pet through the topic instead of importing it (ADR-0250 §14).
    { name: "pet-status", load: () => import("./pet-status-publisher") },
    // Publishes `pet.conversation` for the conversation lists and their write
    // gate, which pin and protect the pet conversation through the topic
    // (ADR-0273 §2). It also releases a pet whose agent was deleted.
    { name: "pet-conversation", load: () => import("./pet-conversation-publisher") },
  ],
})
