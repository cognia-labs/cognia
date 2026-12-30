/**
 * E2E: mobile share-target intent receiver — incoming cognia://share opens
 * the share intake screen with the payload preview.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapCogniaMobile } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"

test.describe("mobile — share target", () => {
  test.beforeEach(async ({ page }) => {
    await injectCapacitor(page, { platform: "android", persistSecureStorage: true })
    await page.goto("/")
    await bootstrapCogniaMobile(page, "standalone", {
      onboardingProgress: {
        version: 2,
        path: "completed",
        completedAt: "2026-01-01T00:00:00.000Z",
      },
    })
    await page.waitForFunction(
      () =>
        (
          window as unknown as { __cogniaCapMock: { getAppUrlOpenListenerCount: () => number } }
        ).__cogniaCapMock.getAppUrlOpenListenerCount() > 0
    )
  })

  test("cognia://share previews the title and text and restores the saved draft after reload", async ({
    page,
  }) => {
    await page.evaluate(() => {
      const mock = (
        window as unknown as { __cogniaCapMock: { pushAppUrlOpen: (url: string) => void } }
      ).__cogniaCapMock
      mock.pushAppUrlOpen("cognia://share?title=Article&text=" + encodeURIComponent("hello share"))
    })
    await expect(page.getByText(/share|分享/i).first()).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText("hello share")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText("Article", { exact: true })).toBeVisible()
    await page.getByRole("button", { name: /Inbox draft|收件箱草稿/ }).click()
    await page.waitForURL((url) => url.pathname === "/" && url.searchParams.has("session"))
    const composer = page.getByRole("textbox", { name: /message|消息/i }).first()
    await expect(composer).toHaveValue("Article\nhello share", { timeout: 15000 })
    // A fresh start lands on the home (ADR-0270 §1); the draft waits in its conversation.
    await page.reload()
    await page.getByTestId("mobile-nav-trigger").click()
    await page.getByRole("button", { name: /Article/ }).first().click()
    await expect(composer).toHaveValue("Article\nhello share", { timeout: 15000 })
  })
})
