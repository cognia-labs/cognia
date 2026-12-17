/**
 * UI module manifest registering the Organization People and Shared Workspaces settings sections.
 */

import { defineUiModule } from "@/lib/modules/define"

// The organization module's UI layer (ADR-0250 §14). Its host layer is
// `lib/organization/module.ts`.
export default defineUiModule({
  id: "organization",
  settingsSections: [
    {
      id: "organization-people",
      group: "account",
      icon: "Users",
      label: "organization.settingsSection.people.label",
      description: "organization.settingsSection.people.description",
      after: "account",
      keywords: [
        "organization",
        "people",
        "members",
        "roster",
        "guests",
        "org role",
        "offboard",
        "ownership",
        "组织",
        "成员",
        "人员",
        "名册",
        "访客",
        "组织角色",
        "移出组织",
        "所有权",
      ],
      load: () => import("./organization-people-section"),
    },
    {
      id: "organization-workspaces",
      group: "account",
      icon: "FolderKanban",
      label: "organization.settingsSection.workspaces.label",
      description: "organization.settingsSection.workspaces.description",
      after: "organization-people",
      keywords: [
        "organization",
        "shared workspaces",
        "workspace",
        "create",
        "rename",
        "archive",
        "restore",
        "retire",
        "purge",
        "组织",
        "共享工作区",
        "工作区",
        "新建",
        "重命名",
        "归档",
        "恢复",
        "停用",
        "清除",
      ],
      load: () => import("./organization-workspaces-section"),
    },
  ],
})
