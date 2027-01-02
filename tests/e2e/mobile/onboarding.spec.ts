/**
 * First-run flow, Capacitor mobile shell (ADR-0122, revised by ADR-0141).
 *
 * Mobile is the shell where the flow changed shape most: the standalone/paired
 * mode chooser that used to be its own route (`/welcome`) is now the flow's
 * welcome step, and that choice is what decides the rest of the sequence — a
 * paired phone gets pairing where the desktop gets a machine scan, and never
 * gets a provider step at all, because it borrows the desktop's credentials.
 *
 * None of that is reachable by unit tests: the fork writes a device-local
 * setting, and the sequence is recomputed from it.
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { touchTargetSize } from "../helpers/gestures"
import { injectCapacitor } from "../helpers/inject-capacitor"

function modeButton(page: Page, mode: "standalone" | "paired") {
  return page.getByRole("button", {
    name: mode === "standalone" ? "Use my own key" : "Pair with a desktop",
    exact: true,
  })
}

async function choosePhoneMode(page: Page, mode: "standalone" | "paired") {
  const button = modeButton(page, mode)
  await expect(button).toHaveAttribute("aria-pressed", "false")
  await button.tap()
  await expect(button).toHaveAttribute("aria-pressed", "true")
  await expect(button).toBeEnabled()
}

test.describe("mobile — first-run onboarding", () => {
  test.beforeEach(async ({ page }) => {
    await injectCapacitor(page)
  })

  test("@critical requires a phone mode, keeps it after reload and allows switching", async ({
    page,
  }) => {
    await page.goto("/onboarding", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("onboarding-welcome")).toBeVisible({ timeout: 30_000 })

    await expect(
      page.getByRole("heading", { level: 1, name: "How should this phone run?" })
    ).toBeVisible()
    const start = page.getByTestId("onboarding-welcome-cta")
    const customise = page.getByTestId("onboarding-welcome-customise")
    await expect(modeButton(page, "paired")).toHaveAttribute("aria-pressed", "false")
    await expect(start).toBeDisabled()
    await expect(customise).toBeDisabled()
    for (const control of [
      modeButton(page, "standalone"),
      modeButton(page, "paired"),
      start,
      customise,
    ]) {
      const { height, width } = await control.evaluate(touchTargetSize)
      expect(height, control.toString()).toBeGreaterThanOrEqual(44)
      expect(width, control.toString()).toBeGreaterThanOrEqual(44)
    }
    await choosePhoneMode(page, "standalone")
    await expect(start).toBeEnabled()
    await expect(customise).toBeEnabled()

    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(modeButton(page, "standalone")).toHaveAttribute("aria-pressed", "true")
    await expect(start).toBeEnabled()
    await choosePhoneMode(page, "paired")
    await expect(modeButton(page, "standalone")).toHaveAttribute("aria-pressed", "false")
    await expect(customise).toBeEnabled()
  })

  test("a paired phone's recommended path is pairing plus the first task", async ({ page }) => {
    await page.goto("/onboarding", { waitUntil: "domcontentloaded" })
    await choosePhoneMode(page, "paired")
    await page.getByTestId("onboarding-welcome-cta").tap()

    await expect(page.getByTestId("onboarding-express")).toBeVisible({ timeout: 30_000 })
    // Its compute and its credentials both live on the desktop it pairs with,
    // so it is offered pairing rather than any credential line.
    await expect(page.getByTestId("onboarding-express-item-pair")).toBeVisible()
    await expect(page.getByTestId("onboarding-express-item-sign-in")).toHaveCount(0)
    await expect(page.getByTestId("onboarding-open-pairing")).toBeVisible()
    // And it will not run a first task it has nothing to run with.
    await expect(page.getByTestId("onboarding-express-apply")).toBeDisabled()
  })

  test("a paired phone gets pairing instead of a scan, and no provider step", async ({ page }) => {
    await page.goto("/onboarding", { waitUntil: "domcontentloaded" })
    await choosePhoneMode(page, "paired")
    await page.getByTestId("onboarding-welcome-customise").tap()

    // There is no local runtime to find — the compute lives on the desktop.
    await expect(page.getByTestId("onboarding-scan-paired")).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId("onboarding-rail-provider")).toHaveCount(0)
    await expect(page.getByTestId("onboarding-open-pairing")).toBeVisible()
  })

  test("@critical a standalone phone reaches the provider step and the universal card", async ({
    page,
  }) => {
    await page.goto("/onboarding", { waitUntil: "domcontentloaded" })
    await choosePhoneMode(page, "standalone")
    await page.getByTestId("onboarding-welcome-customise").tap()

    await expect(page.getByTestId("onboarding-provider")).toBeVisible({ timeout: 30_000 })
    await page.getByTestId("onboarding-continue").click()

    await expect(page.getByTestId("onboarding-first-run")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("onboarding-card-summarize-web")).toBeVisible()
    // No filesystem on a phone.
    await expect(page.getByTestId("onboarding-card-read-folder")).toHaveCount(0)
  })
})
