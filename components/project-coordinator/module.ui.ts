import { defineUiModule } from "@/lib/modules/define"

// The project coordinator's UI layer (ADR-0250 §14). Its host layer is
// `lib/project-coordinator/module.ts`. At the end of a conversation, the pull
// request it opened: CI and review state, the actions they allow, and
// feedback waiting to be handed to the agent (ADR-0268 P2); `chat.footer`
// passes the conversation as `context.sessionId`.
export default defineUiModule({
  id: "project-coordinator",
  slots: {
    "chat.footer": () => import("./thread-pr-card"),
  },
})
