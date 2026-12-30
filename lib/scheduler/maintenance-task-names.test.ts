import { readFileSync } from "fs"
import { join } from "path"

import en from "@/i18n/messages/en/scheduler.json"
import zhCN from "@/i18n/messages/zh-CN/scheduler.json"

import {
  MAINTENANCE_TASK_NAMES,
  maintenanceTaskName,
  PRESENCE_TASK_NAME_PREFIX,
} from "./maintenance-task-names"
import { isSilentMaintenanceType } from "./maintenance-tasks"

/** Where each task's row is created. */
const OWNERS: Record<string, string> = {
  "provider-diagnostics-refresh": "lib/provider-diagnostics/refresh.ts",
  "conversation-auto-archive": "lib/chat/auto-archive-schedule.ts",
  "files-trash-purge": "lib/files-library/trash-purge-schedule.ts",
  "harness-evolution-sweep": "lib/harness/runtime/background.ts",
  "github-issue-sync": "lib/issues/github-sync-schedule.ts",
  "external-sync-renewal": "lib/external-services/sync/renewal.ts",
}
const CONNECTORS = "lib/connectors/housekeeping-scheduler.ts"
const source = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8")

const MESSAGES = {
  en: en as unknown as Record<string, Record<string, string>>,
  "zh-CN": zhCN as unknown as Record<string, Record<string, string>>,
}

test.each(Object.entries(MAINTENANCE_TASK_NAMES))(
  "%s is upkeep, and its owner still creates it under the name matched here",
  (type, { shipped }) => {
    expect(isSilentMaintenanceType(type)).toBe(true)
    expect(source(OWNERS[type] ?? CONNECTORS)).toContain(`name: "${shipped}"`)
  }
)

test("the presence refresh is named after its account by its owner", () => {
  expect(source("lib/connectors/presence/usage-status-runner.ts")).toContain(
    `name: \`${PRESENCE_TASK_NAME_PREFIX}\${adapterId}\``
  )
  expect(
    maintenanceTaskName({ type: "connection:presence:refresh", name: "Usage presence · slack:t1" })
  ).toEqual({ nameKey: "unifiedNames.usagePresence", nameValues: { account: "slack:t1" } })
})

test.each(Object.entries(MESSAGES))("every name is translated in %s", (_locale, messages) => {
  const keys = [
    ...Object.values(MAINTENANCE_TASK_NAMES).map((entry) => entry.nameKey),
    "unifiedNames.usagePresence",
  ]
  for (const key of keys) {
    const [group, name] = key.split(".")
    expect([key, typeof messages[group][name]]).toEqual([key, "string"])
  }
})

test("keeps the name a user gave a task, and any task of their own", () => {
  expect(
    maintenanceTaskName({ type: "files-trash-purge", name: "Empty the bin on Sundays" })
  ).toEqual({})
  expect(maintenanceTaskName({ type: "agent-team", name: "Files Trash purge" })).toEqual({})
})
