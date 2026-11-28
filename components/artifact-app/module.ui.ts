import { defineUiModule } from "@/lib/modules/define"

// Artifact Apps' UI layer (ADR-0261, ADR-0250 §14). Its host layer is
// `lib/artifact-app/module.ts`.
export default defineUiModule({
  id: "artifact-app",
  // Install, publish and manage from the artifact panel's action row; the
  // panel passes the shown artifact as `context.artifactId`.
  slots: {
    "artifact.actions": () => import("./artifact-app-menu"),
  },
  settingsSections: [
    {
      id: "artifact-apps",
      group: "chat",
      icon: "AppWindow",
      label: "artifactApp.settingsSection.label",
      description: "artifactApp.settingsSection.description",
      after: "artifacts",
      // OS entries and app windows exist only in the desktop shell.
      profiles: ["desktop"],
      keywords: [
        "artifact app",
        "artifact apps",
        "app",
        "install",
        "desktop app",
        "publish",
        "rollback",
        "应用",
        "安装",
        "桌面应用",
        "发布",
        "回滚",
      ],
      load: () => import("./artifact-apps-section"),
    },
  ],
  // Loads the `artifact-installs` port at boot for the deletion guards, and
  // answers the publish and agent-deletion requests (main window only).
  effects: [{ name: "artifact-app-dialogs", load: () => import("./artifact-app-dialog-host") }],
})
