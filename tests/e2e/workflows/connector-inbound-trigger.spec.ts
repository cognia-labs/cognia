/**
 * E2E: connector.inbound → workflow trigger, the half a browser can show.
 *
 * `ConnectorBus.dispatchInboundFull` hands an inbound message to every matching
 * workflow. A browser runs no connector, so the Inbox has to say that it needs
 * a host, while the workflow audit still opens. The message → run half needs
 * the native connector runtime and lives in
 * `tests/e2e/tauri/connector-inbound-trigger.spec.ts`.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"

test.describe("connector.inbound → workflow trigger", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
  })

  test("the Inbox opens and asks for a host", async ({ page }) => {
    await page.goto("/inbox", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("inbox-requires-host")).toBeVisible({ timeout: 15_000 })
  })

  test("the workflow audit tab reads the audit log", async ({ page }) => {
    await page.goto("/settings?section=workflows&wfTab=audit", { waitUntil: "domcontentloaded" })
    // Shown once the query has answered; placeholders stand there before that.
    await expect(page.getByRole("tabpanel").getByText("Audit log", { exact: true })).toBeVisible({
      timeout: 15_000,
    })
  })
})
