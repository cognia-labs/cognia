/**
 * Settings → Pet in a browser with no paired desktop (ADR-0273 §12). The pet
 * runs only in the desktop app, and a browser sees it only through a paired
 * desktop that advertises `pet_get`; without one, a deep link gets the
 * settings shell's refusal, never the pet's controls. Native persistence of
 * the pet's own preferences lives in tauri/pet.
 */
import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"

test("an unpaired browser is refused Settings → Pet and returns to chat", async ({ page }) => {
  await page.goto("/")
  await resetCogniaDb(page)
  // Settings returns through browser history; enter from the completed chat shell.
  await page.goto("/")
  await page.goto("/settings?section=pet", { waitUntil: "domcontentloaded" })
  await expect(page.getByText("Not available on this host", { exact: true })).toBeVisible()
  await expect(page.getByTestId("settings-pet-section")).toHaveCount(0)
  await expect(page.getByRole("switch", { name: "Follow pointer" })).toHaveCount(0)
  await expect(page.getByTestId("pet-dnd")).toHaveCount(0)
  await page.getByRole("button", { name: "Back to conversation", exact: true }).click()
  await expect(page).toHaveURL(/\/$/)
})
