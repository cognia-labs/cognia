import { defineUiModule } from "@/lib/modules/define"

// The artifacts module's UI layer (ADR-0250 §14). Its host layer is
// `lib/artifacts/module.ts`, whose `artifact_create` tool an ordinary
// conversation is offered unless agent authoring is switched off. Its starter
// asks for a small interactive tool that runs right in the conversation, in a
// workspace or without one, fourth on the row (ADR-0270 amendment A4), and
// leaves the row while that setting is off.
export default defineUiModule({
  id: "artifact",
  welcomeStarters: [
    {
      id: "tool",
      icon: "Wrench",
      title: "artifacts.welcomeStarters.tool.title",
      prompt: "artifacts.welcomeStarters.tool.prompt",
      context: "any",
      setting: "artifacts.agentAuthoring",
      order: 35,
    },
  ],
})
