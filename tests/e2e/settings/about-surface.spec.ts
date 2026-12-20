/**
 * E2E: Settings → About surface (G01–G18 regression coverage).
 *
 * Verifies:
 *   - Hero identity & copy-version affordance, and working "Open Update Center"
 *     navigation straight to `?section=updates` without dead clicks or ghost jumps (G01)
 *   - Redacted diagnostics preview & web diagnostics facts (G03, G11)
 *   - AGPL-3.0 license badge + semantic external anchors + searchable dependency list (G04, G14)
 *   - Balanced 6-tile Resources card including Service Status and in-app Report Problem (G10, G13)
 *   - Web PWA install card replacing disabled desktop update chrome (G07, G13)
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { ensureAppMounted, setCogniaSettings } from "../helpers/db-reset"

test.describe("settings — About surface", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await ensureAppMounted(page)
    await setCogniaSettings(page, {
      onboardingProgress: {
        version: 2,
        path: "completed",
        completedAt: "2026-01-01T00:00:00.000Z",
      },
    })
    await page.goto("about:blank")
  })

  test("renders elevated About bento cards, AGPL-3.0 legal links, 6 resources, and searchable deps", async ({
    page,
  }) => {
    await page.goto("/settings?section=about", { waitUntil: "domcontentloaded" })

    await expect(page.getByTestId("about-section")).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId("about-hero")).toBeVisible()
    await expect(page.getByTestId("hero-copy-version")).toBeVisible()

    // Web renders the unified PWA install/update card instead of disabled desktop UpdateCard.
    await expect(page.getByTestId("install-app-card")).toBeVisible()
    await expect(page.getByTestId("about-update-card")).toHaveCount(0)

    // System diagnostics shows real web locale & preview toggle.
    await expect(page.getByTestId("row-locale")).toBeVisible()
    await page.getByTestId("preview-diagnostics").click()
    await expect(page.getByTestId("diagnostics-preview")).toBeVisible()

    // Balanced 6-tile Resources card with semantic links + Service Status.
    for (const key of ["docs", "issues", "status", "releases", "repo", "community"]) {
      await expect(page.getByTestId(`resource-${key}`)).toBeVisible()
    }
    await expect(page.getByTestId("resource-status")).toHaveAttribute("href", /^https:\/\//)

    // AGPL-3.0 license badge + searchable open-source inventory.
    await expect(page.getByTestId("license-badge")).toHaveText("AGPL-3.0")
    await page.getByTestId("dependencies-toggle").click()
    const search = page.getByTestId("deps-search-input")
    await expect(search).toBeVisible()
    await search.fill("zod")
    await expect(page.getByText("zod", { exact: true }).first()).toBeVisible()
  })

  test("navigates directly to Updates when clicking Open Update Center from About (G01)", async ({
    page,
  }) => {
    await page.goto("/settings?section=about", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("about-section")).toBeVisible({ timeout: 20_000 })

    await page.getByTestId("hero-open-update-center").click()
    await expect.poll(() => new URL(page.url()).searchParams.get("section")).toBe("updates")
    await expect(page.getByTestId("updates-section")).toBeVisible({ timeout: 15_000 })
  })
})
