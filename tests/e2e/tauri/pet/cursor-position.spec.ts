/**
 * Cursor IPC, pointer tracking and do not disturb need the desktop host.
 * tests/e2e/pet covers the standalone browser.
 */

import { expect, test } from "../fixtures"
import { gotoTauri, invokeTauri } from "../../helpers/tauri-page"
import { resetCogniaDb } from "../../helpers/db-reset"

test.describe("tauri: pet cursor position", () => {
  test("returns a finite x/y coordinate pair", async ({ page }) => {
    const position = await invokeTauri<{ x: number; y: number }>(
      page,
      "pet_window_get_cursor_position"
    )
    expect(position).not.toBeNull()
    expect(Number.isFinite(position?.x)).toBe(true)
    expect(Number.isFinite(position?.y)).toBe(true)
    expect(Object.keys(position ?? {}).sort()).toEqual(["x", "y"])
  })
})

test.describe("tauri: pet — governed appearance", () => {
  test("persists the local-only gaze preference", async ({ page }) => {
    await resetCogniaDb(page)
    // The gaze switch sits on Settings → Pet's appearance pane (ADR-0273 §13).
    await gotoTauri(page, "/settings?section=pet&petPane=appearance")

    const gaze = page.getByRole("switch", { name: "Follow pointer" })
    await expect(gaze).toBeVisible()
    await expect(gaze).toBeChecked()
    await gaze.click()
    await expect(gaze).not.toBeChecked()

    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.getByRole("switch", { name: "Follow pointer" })).not.toBeChecked()
  })
})

test("desktop do not disturb persists its end time and can be ended early", async ({ page }) => {
  await resetCogniaDb(page)
  await gotoTauri(page, "/settings?section=pet&petPane=dnd")
  const start = page.getByTestId("pet-dnd-preset-hour")
  const active = page.getByTestId("pet-dnd-active")
  await expect(start).toBeEnabled()
  await expect(active).toHaveCount(0)
  await start.click()
  await expect(active).toContainText("Do not disturb until")
  const until = await active.innerText()

  await page.reload({ waitUntil: "domcontentloaded" })
  await expect(active).toHaveText(until, { useInnerText: true })
  await active.getByRole("button", { name: "End now" }).click()
  await expect(active).toHaveCount(0)
  await page.reload({ waitUntil: "domcontentloaded" })
  await expect(start).toBeEnabled()
  await expect(active).toHaveCount(0)
})
