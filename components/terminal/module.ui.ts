import { defineUiModule } from "@/lib/modules/define"

// The terminal module's UI layer (ADR-0250 §14). Its host layer is
// `lib/terminal/module.ts`.
export default defineUiModule({
  id: "terminal",
  effects: [
    // The lightweight SSH workspace's open flow (ADR-0082 D1.2): the folder
    // picker, the trust prompt and the bind, answering the request the
    // `/devices` card, the dock's new-terminal menu and the command palette
    // send. Acts in the main window only.
    {
      name: "ssh-workspace-open",
      load: () => import("./ssh-workspace/ssh-workspace-open-host"),
    },
  ],
})
