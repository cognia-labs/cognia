/**
 * Windows Tauri E2E: the pet's real cursor IPC and its local-only gaze
 * preference. These journeys need the desktop host; a browser companion
 * verifies the refusal instead (tests/e2e/pet).
 */

import { expect, test } from "../fixtures"
import { resetCogniaDb } from "../../helpers/db-reset"

test.describe("tauri: pet cursor position", () => {
  test("returns a finite x/y coordinate pair", async ({ page }) => {
    await page.goto("/")
    const position = await page.evaluate(async () => {
      const { invoke } = await import("@tauri-apps/api/core")
      return await invoke<{ x: number; y: number }>("pet_window_get_cursor_position")
    })

    expect(position).not.toBeNull()
    expect(Number.isFinite(position?.x)).toBe(true)
    expect(Number.isFinite(position?.y)).toBe(true)
    expect(Object.keys(position ?? {}).sort()).toEqual(["x", "y"])
  })
})

test.describe("tauri: pet — governed appearance", () => {
  test("persists the local-only gaze preference", async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
    // The gaze switch sits on Settings → Pet's appearance pane (ADR-0273 §13).
    await page.goto("/settings?section=pet&petPane=appearance", { waitUntil: "domcontentloaded" })

    const gaze = page.getByRole("switch", { name: "Follow pointer" })
    await expect(gaze).toBeVisible()
    await expect(gaze).toBeChecked()
    await gaze.click()
    await expect(gaze).not.toBeChecked()

    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.getByRole("switch", { name: "Follow pointer" })).not.toBeChecked()
  })
})
