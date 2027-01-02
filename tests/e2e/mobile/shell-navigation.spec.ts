import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../helpers/db-reset"
import { waitForAppListeners, type CapacitorAppWindow } from "../helpers/inject-capacitor"
import { openInbox } from "./companion-fixture"

test("@smoke the phone's tab bar selects one tab and shows its destination", async ({ page }) => {
  await bootstrapStandaloneMobile(page)
  const bar = page.getByRole("tablist", { name: "Main navigation" })
  await expect(bar.getByRole("tab")).toHaveCount(4)
  await expect(bar.getByRole("tab", { selected: true })).toHaveAccessibleName("Conversations")
  for (const [name, path, screen] of [
    ["Workflows", "/workflows", "mobile-workflow-list"],
    ["Discover", "/discover", "discover-page"],
    ["Me", "/me", "me-page"],
    ["Conversations", "/", "welcome-composer"],
  ] as const) {
    await test.step(`Open ${name}`, async () => {
      await bar.getByRole("tab", { name, exact: true }).click()
      await expect(page).toHaveURL((url) => url.pathname === path)
      await expect(bar.getByRole("tab", { selected: true })).toHaveAccessibleName(name)
      await expect(page.getByTestId(screen)).toBeVisible()
    })
  }
})

test("@critical Back closes the menu before leaving the page, then returns from Inbox", async ({
  page,
  browserName,
}) => {
  await bootstrapStandaloneMobile(page)
  await waitForAppListeners(page)
  const pressAndroidBack = (canGoBack: boolean) =>
    page.evaluate((available) => {
      ;(window as unknown as CapacitorAppWindow).__cogniaCapMock.pushBackButton(available)
    }, canGoBack)
  const windowActions = () =>
    page.evaluate(() => (window as unknown as CapacitorAppWindow).__cogniaCapMock.windowActions())
  const android = browserName === "chromium"
  await page.getByTestId("mobile-actions-trigger").click()
  const menu = page.getByRole("menu")
  await expect(menu).toBeVisible()
  if (android) await pressAndroidBack(false)
  else await page.keyboard.press("Escape")
  await expect(menu).toBeHidden()
  await expect(page).toHaveURL((url) => url.pathname === "/")
  expect(await windowActions()).toEqual([])

  await openInbox(page)
  await expect(page).toHaveURL((url) => url.pathname === "/inbox/all")
  if (android) await pressAndroidBack(true)
  else await page.goBack()
  await expect(page).toHaveURL((url) => url.pathname === "/")
  await expect(page.getByTestId("welcome-composer")).toBeVisible()
  expect(await windowActions()).toEqual([])

  if (android) {
    await pressAndroidBack(false)
    await expect.poll(windowActions).toEqual(["minimize"])
    await expect(page.getByTestId("welcome-composer")).toBeVisible()
  }
})
