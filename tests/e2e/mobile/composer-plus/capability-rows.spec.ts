/**
 * E2E: the mobile `+` sheet's injected capability rows (Capacitor shell).
 *
 * The sheet's own entries are `PlusRow`s — full-width, 44px-tall
 * `menuitem`/`menuitemcheckbox` rows. The capability controls the composer
 * injects (web search, skills) must present identically: a phone has no hover
 * state to rescue a small or ambiguous target, so the row contract is checked
 * for real here, not just mocked in jsdom.
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile, setCogniaSettings } from "../../helpers/db-reset"
import { touchTargetSize } from "../../helpers/gestures"
import { seedSkill } from "../../helpers/seed-workflow"
import { createMockAnthropicServer } from "../../mocks/anthropic/server"

// `resolveWebAccess` gates the row's `preSearch` on the master switch AND a
// configured provider — seed both.
const TAVILY_PROVIDER = {
  searchEnabled: true,
  searchProviders: { tavily: { providerId: "tavily", enabled: true, apiKey: "e2e-key" } },
}

async function openPlusSheet(page: Page) {
  await page.goto("/", { waitUntil: "domcontentloaded" })
  await page.getByTestId("composer-plus-toggle").click()
  await expect(page.getByTestId("composer-plus-menu")).toBeVisible()
}

test.describe("mobile composer plus — capability rows", () => {
  test.beforeEach(async ({ page }) => {
    await bootstrapStandaloneMobile(page)
  })

  test("injected rows are touch-sized menu items and the web row toggles", async ({ page }) => {
    await setCogniaSettings(page, TAVILY_PROVIDER)
    await openPlusSheet(page)

    const sheet = page.getByTestId("composer-plus-menu")
    const webRow = sheet.getByRole("menuitemcheckbox", { name: "Toggle web search" })
    const skillRow = sheet.getByTestId("composer-skill-trigger")
    // The sheet's own checkable row is the yardstick for size.
    const planRow = sheet.getByRole("menuitemcheckbox", { name: "Plan mode" })
    await expect(webRow).toBeVisible()
    await expect(skillRow).toBeVisible()
    await expect(skillRow).toHaveRole("menuitem")
    await expect(planRow).toBeVisible()

    const [webBox, skillBox, planBox] = await Promise.all(
      [webRow, skillRow, planRow].map((row) => row.evaluate(touchTargetSize))
    )
    for (const box of [webBox, skillBox]) {
      expect(box.height).toBeGreaterThanOrEqual(44)
      expect(Math.abs(box.width - planBox.width)).toBeLessThanOrEqual(1)
    }

    // Drill-down affordance, same as the sheet's submenu rows.
    await expect(skillRow.locator("svg.lucide-chevron-right")).toBeVisible()

    // menuitem semantics: the state is `aria-checked`, not `aria-pressed`,
    // and the sheet stays open so the dot is the feedback.
    await expect(webRow).toHaveAttribute("aria-checked", "false")
    await webRow.click()
    await expect(webRow).toHaveAttribute("aria-checked", "true")
    await expect(webRow.locator(".bg-primary")).toBeVisible()
  })

  test("applies a skill picked in the sheet to the welcome message", async ({ page }) => {
    const server = createMockAnthropicServer()
    await server.start()
    try {
      const name = "Phone release checklist"
      const body = "Check release evidence from the phone before signing off."
      await setCogniaSettings(page, {
        defaultProvider: "anthropic",
        providerSettings: {
          anthropic: { enabled: true, apiKey: "test-e2e-key", baseURL: `${server.baseUrl}/v1` },
        },
      })
      await seedSkill(page, { name, body })
      await openPlusSheet(page)
      const sheet = page.getByTestId("composer-plus-menu")
      await sheet.getByTestId("composer-skill-trigger").click()
      const item = sheet.getByRole("option", { name, exact: true })
      await item.click()
      await expect(item).toHaveAttribute("data-picked", "true")
      await sheet.getByTestId("composer-plus-back").click()
      await expect(sheet.getByTestId("composer-plus-root")).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(sheet).toBeHidden()

      const composer = page
        .getByTestId("welcome-composer")
        .getByRole("textbox", { name: /message/i })
      const prompt = "Review this release from my phone"
      await composer.fill(prompt)
      await composer.press("Enter")
      await expect(
        page.getByRole("log").getByText(`[mock-anthropic-echo] ${prompt}`, { exact: true })
      ).toBeVisible()
      const requests = server.messagesCalls.filter(
        (call) =>
          call.stream && JSON.stringify(call.messages.at(-1)?.content ?? "").includes(prompt)
      )
      expect(requests.map((call) => JSON.stringify(call.system ?? "").includes(body))).toEqual([
        true,
      ])
    } finally {
      await server.stop()
    }
  })

  test("a web row that cannot search yet says why and leads to its setting", async ({ page }) => {
    await openPlusSheet(page)

    const sheet = page.getByTestId("composer-plus-menu")
    // Nothing to toggle, so it is not a checkbox. The reason is in the row
    // because there is no hover tooltip on touch.
    await expect(sheet.getByRole("menuitemcheckbox", { name: "Toggle web search" })).toHaveCount(0)
    const webRow = sheet
      .getByRole("menuitem")
      .filter({ hasText: "Web search is off — turn it on in Settings → Web search" })
    await expect(webRow).toBeVisible()
    await expect(webRow.locator("svg.lucide-chevron-right")).toBeVisible()
  })
})
