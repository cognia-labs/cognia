import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"
import { submitHealthCheck, successfulManualReceipt, TASK_NAME } from "../helpers/scheduler"

test("mobile scheduler keeps the selected task separate from its list and restores a manual run", async ({
  page,
}) => {
  await page.goto("/")
  await resetCogniaDb(page)
  await page.goto("about:blank")
  await page.goto("/scheduler", { waitUntil: "domcontentloaded" })

  await expect(page.getByRole("heading", { name: "Task Scheduler", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Create scheduled task", exact: true }).click()
  await submitHealthCheck(page)
  const heading = page.getByRole("heading", { name: TASK_NAME, level: 2 })
  const item = page.getByRole("button", { name: new RegExp(TASK_NAME) })
  await expect(heading).toBeVisible()
  const list = page.getByTestId("mobile-scheduler-page")
  await expect(list).toHaveJSProperty("inert", true)
  const canFocusTask = () =>
    item.evaluate((button) => {
      button.focus()
      return button === document.activeElement
    })
  expect(await canFocusTask()).toBe(false)
  await page.getByRole("button", { name: "Run Now", exact: true }).click()
  await successfulManualReceipt(page)
  await page.getByRole("button", { name: "Back", exact: true }).click()
  await expect(heading).toBeHidden()
  await expect(page).toHaveURL(/\/me\/scheduler\/?$/)
  await expect(list).toHaveJSProperty("inert", false)
  await expect(item).toBeVisible()
  expect(await canFocusTask()).toBe(true)

  await page.reload({ waitUntil: "domcontentloaded" })
  await item.click()
  await expect(heading).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(
    false
  )
  const receipt = await successfulManualReceipt(page)
  await receipt.click()
  await expect(page.getByText("triggerSource", { exact: false })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(
    false
  )
})
