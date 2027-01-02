/**
 * E2E: mobile share-target intent receiver — incoming cognia://share opens
 * the share intake screen with the payload preview.
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../helpers/db-reset"
import { waitForAppListeners, type CapacitorAppWindow } from "../helpers/inject-capacitor"

async function expectArticle(page: Page, shareId: string) {
  await expect(page).toHaveURL(
    (url) => url.pathname === "/share-target" && url.searchParams.get("shareId") === shareId
  )
  await expect(page.getByRole("heading", { name: "Share via cognia" })).toBeVisible()
  const preview = page.getByTestId("share-target-preview")
  await expect(preview.getByText("Article", { exact: true })).toBeVisible()
  await expect(preview.getByText("hello share", { exact: true })).toBeVisible()
}

test.describe("mobile — share target", () => {
  test.beforeEach(async ({ page }) => {
    await bootstrapStandaloneMobile(page)
    await waitForAppListeners(page)
  })

  test("@critical cognia://share reopens an unfinished share, restores the saved draft and accepts a fresh share of the same text", async ({
    page,
  }) => {
    const share = (id: string) => `cognia://share?title=Article&text=hello%20share&shareId=${id}`
    const first = "article-001"
    await page.evaluate((url) => {
      const mock = (window as unknown as CapacitorAppWindow).__cogniaCapMock
      mock.setLaunchUrl(url)
      mock.pushAppUrlOpen(url)
    }, share(first))
    await expectArticle(page, first)

    // Start at home so the Activity launch URL alone must recover the unfinished share.
    await page.goto("/")
    await expectArticle(page, first)
    await page.getByRole("button", { name: "Inbox draft" }).click()
    await page.waitForURL((url) => url.pathname === "/" && url.searchParams.has("session"))
    const composer = page.getByRole("textbox", { name: /message|消息/i }).first()
    await expect(composer).toHaveValue("Article\nhello share", { timeout: 15000 })
    // A fresh start lands on the home (ADR-0270 §1); the draft waits in its conversation.
    await page.reload()
    await waitForAppListeners(page)
    await expect(page).toHaveURL((url) => url.pathname === "/")
    await page.getByTestId("mobile-nav-trigger").click()
    await page
      .getByRole("button", { name: /Article/ })
      .first()
      .click()
    await expect(composer).toHaveValue("Article\nhello share", { timeout: 15000 })
    const second = "article-002"
    await page.evaluate((url) => {
      ;(window as unknown as CapacitorAppWindow).__cogniaCapMock.pushAppUrlOpen(url)
    }, share(second))
    await expectArticle(page, second)
  })

  test("@critical a share received in the background keeps readable files with the draft and releases the native copies", async ({
    page,
  }) => {
    const shareId = "background-001"
    const filename = "minutes.txt"
    const content = "Three decisions from the meeting."
    const bytes = Buffer.from(content)
    const file = {
      name: filename,
      path: `/intake/${shareId}/1`,
      mimeType: "text/plain",
      size: bytes.length,
    }
    const reads: string[] = []
    await page.route(`**/_capacitor_file_${file.path}`, (route) => {
      reads.push(route.request().method())
      return route.fulfill({ contentType: file.mimeType, body: bytes })
    })
    await page.evaluate(
      ({ shareId, file }) => {
        const mock = (window as unknown as CapacitorAppWindow).__cogniaCapMock
        mock.pushAppStateChange(false)
        mock.queueFileShare(shareId, {
          title: "Meeting",
          text: "Review before sending",
          items: [
            file,
            { name: "private.bin", mimeType: "application/octet-stream", skipped: "unreadable" },
          ],
        })
        mock.pushAppStateChange(true)
      },
      { shareId, file }
    )
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === "/share-target" &&
        url.searchParams.get("shareId") === shareId &&
        url.searchParams.get("files") === "1"
    )
    await expect(page.getByTestId("share-target-file")).toContainText(filename)
    await expect(page.getByTestId("share-target-file-skipped")).toContainText("private.bin")
    await expect(page.getByTestId("share-target-file-skipped")).toContainText("Could not be read")
    const pending = () =>
      page.evaluate(() =>
        (window as unknown as CapacitorAppWindow).__cogniaCapMock.pendingShareIds()
      )
    expect(await pending()).toEqual([shareId])

    await page
      .getByTestId("share-target-quick-actions")
      .getByRole("button", { name: "New conversation" })
      .click()
    await page.waitForURL((url) => url.pathname === "/" && url.searchParams.has("session"))
    expect(reads).toEqual(["GET"])
    const body = "Meeting\nReview before sending"
    const composer = page.getByRole("textbox", { name: /message/i }).first()
    const chip = page.getByTestId("composer-attachment-chip")
    await expect(composer).toHaveValue(body)
    await expect(chip).toContainText(filename)
    expect(await pending()).toEqual([])

    await page.unroute(`**/_capacitor_file_${file.path}`)
    await page.reload()
    await waitForAppListeners(page)
    await page.getByTestId("mobile-nav-trigger").click()
    await page
      .getByRole("button", { name: /Meeting/ })
      .first()
      .click()
    await expect(composer).toHaveValue(body)
    await expect(chip).toHaveCount(1)
    await chip.getByRole("button", { name: `Preview ${filename}` }).click()
    const preview = page.getByRole("dialog", { name: filename })
    await expect(preview).toBeVisible()
    await expect(preview).toContainText(content)
  })
})
