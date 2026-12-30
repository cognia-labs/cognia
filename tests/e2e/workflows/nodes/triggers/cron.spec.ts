/**
 * E2E: trigger.cron — schedule registration + timezone editor.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../../../helpers/db-reset"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertNodeOnCanvas,
  expectInspectorFieldValue,
  fillInspectorField,
  openNodeInspector,
  reopenAndAssertNode,
  saveWorkflow,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — trigger.cron", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("seeded cron trigger renders + schedule + timezone fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "trigger-cron")
    await assertNodeOnCanvas(page, { kind: "trigger.cron", label: "Cron" })
    await openNodeInspector(page, "trigger.cron")
    await expectInspectorFieldValue(page, "cron", "0 9 * * *")
    await expectInspectorFieldValue(page, "timezone", "UTC")
    await fillInspectorField(page, "cron", "15 10 * * 1-5")
    await fillInspectorField(page, "timezone", "Asia/Kathmandu")
    await saveWorkflow(page)
    await expect(page.getByTestId("workflow-save")).toBeDisabled({ timeout: 10_000 })
    await reopenAndAssertNode(page, wfId, { kind: "trigger.cron", label: "Cron" })
    await openNodeInspector(page, "trigger.cron")
    await expectInspectorFieldValue(page, "cron", "15 10 * * 1-5")
    await expectInspectorFieldValue(page, "timezone", "Asia/Kathmandu")
  })
})
