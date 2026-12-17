import { defineUiModule } from "@/lib/modules/define"

// The Squads module's UI layer (ADR-0250 §14). Its host layer is
// `lib/squads/module.ts`. `chat.footer` passes the conversation as
// `context.sessionId`: a Squad conversation in a lightweight SSH workspace
// shows what blocks the Squad there, a run waiting for the SSH host, and the
// agent changes on the host (ADR-0082, 2026-12-17 amendment).
export default defineUiModule({
  id: "squads",
  slots: {
    "chat.footer": () => import("./ssh-squad-footer"),
  },
  effects: [
    // A room member's hand-off proposal, drawn in place of its tool call
    // (ADR-0252 §4).
    {
      name: "room-handoff-card",
      load: () => import("./room-handoff/room-handoff-card-effect"),
    },
  ],
  settingsSections: [
    {
      id: "squads",
      group: "agents",
      icon: "Users",
      label: "squads.settingsSection.label",
      description: "squads.settingsSection.description",
      after: "subagents",
      layout: "fill",
      keywords: [
        "squad",
        "squads",
        "小队",
        "team",
        "teams",
        "multi-agent",
        "supervisor",
        "round-robin",
        "agent team",
        "团队",
        "多代理",
      ],
      load: () => import("@/components/settings/squads/squads-section"),
    },
  ],
})
