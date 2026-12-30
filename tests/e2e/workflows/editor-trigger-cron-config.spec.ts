/**
 * E2E: configure a trigger.cron node and assert the saved draft carries it.
 *
 * The draft graph is the only store a trigger lives in: the native cron
 * daemon and the Scheduler list read the published version's own nodes, so
 * there is no separate trigger table to check (firing requires the Tauri
 * scheduler and a publish).
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"
import { seedAndOpenWorkflow } from "../helpers/seed-workflow"
import {
  addNodeFromSidebar,
  expectInspectorFieldValue,
  fillInspectorField,
  openNodeInspector,
  reopenAndAssertNode,
  saveWorkflow,
} from "../helpers/workflow-spec-helpers"

test.describe("workflow editor — trigger.cron config", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("adding trigger.cron + saving persists its expression in the draft", async ({ page }) => {
    const id = await seedAndOpenWorkflow(page, "manual-ai")

    await addNodeFromSidebar(page, "trigger.cron")
    await openNodeInspector(page, "trigger.cron")
    await fillInspectorField(page, "cron", "*/5 * * * *")
    await saveWorkflow(page)
    await expect(page.getByTestId("workflow-save")).toBeDisabled({ timeout: 10_000 })

    await reopenAndAssertNode(page, id, { kind: "trigger.cron" })
    await expect(page.getByTestId("wf-node-trigger.cron")).toHaveCount(1)
    await openNodeInspector(page, "trigger.cron")
    await expectInspectorFieldValue(page, "cron", "*/5 * * * *")
  })
})
