import { defineUiModule } from "@/lib/modules/define"

// The radar module's UI layer (ADR-0250 §14). Its host layer is
// `lib/radar/module.ts`. The report is its own Settings section; it filled the
// pet console's Extensions tab until ADR-0273 deleted that console.
export default defineUiModule({
  id: "radar",
  settingsSections: [
    {
      id: "radar",
      group: "capabilities",
      icon: "Radar",
      label: "radar.settingsSection.label",
      description: "radar.settingsSection.description",
      keywords: [
        "radar",
        "attention radar",
        "info diet",
        "reading report",
        "blind spots",
        "雷达",
        "注意力雷达",
        "信息饮食",
        "阅读报告",
        "盲区",
      ],
      load: () => import("./radar-settings-section"),
    },
  ],
})
