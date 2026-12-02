import { defineUiModule } from "@/lib/modules/define"

// The Team Files module's UI layer (ADR-0262, ADR-0250 §14). Its host layer is
// `lib/team-files/module.ts`.
export default defineUiModule({
  id: "team-files",
  settingsSections: [
    {
      id: "team-files",
      group: "workspace",
      icon: "Cloud",
      label: "teamFiles.settingsSection.label",
      description: "teamFiles.settingsSection.description",
      keywords: [
        "team files",
        "cloud drive",
        "quota",
        "retention",
        "version history",
        "access tokens",
        "file activity",
        "audit",
        "团队文件",
        "云盘",
        "配额",
        "保留期",
        "访问令牌",
        "文件活动",
        "审计",
      ],
      load: () => import("./team-files-settings-section"),
    },
  ],
})
