/**
 * E2E: plugin workspace responsive layout + URL-driven navigation.
 *
 * Replaces a 60-test sweep (21% of the whole suite) that asserted the
 * PREVIOUS generation of this UI: a `?tab=` model with tabs that no longer
 * exist, Tailwind class strings (`lg:grid-cols-[200px_1fr]`,
 * `grid-cols-1 md:grid-cols-2`) that appear nowhere in the current tree,
 * dead-code assertions discarded via `void`, and tab checks that never
 * compared against the URL. Those tests passed with the CSS deleted and
 * failed on cosmetic renames — exactly inverted signal.
 *
 * The current workspace (components/plugins/plugin-panel.tsx) is a
 * FeaturePageShell: one nav rail that also carries the Library's capability
 * facets, a center pane, and a detail pane that exists only while a plugin is
 * selected. It is driven by `?section=` (+ `&gov=`), with legacy `?tab=` deep
 * links translated via router.replace. Below 1024px the facets move into the
 * "Categories" sheet; a phone renders its own body
 * (components/mobile/plugins/plugins-mobile-body.tsx). These tests measure
 * THAT: real geometry, real URL rewrites, real pane presence per breakpoint.
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"

const DESKTOP = { width: 1440, height: 900 }
const MOBILE = { width: 375, height: 812 }

/** Facet rows read "<capability> <count>"; the unfiltered row is always first. */
function facetRows(page: Page) {
  return page.getByTestId("plugin-category-facets").getByRole("button")
}

/** The plugins the Library lists right now. */
function libraryRows(page: Page) {
  return page.getByTestId("plugin-library-pane").locator('[data-testid^="plugin-library-row-cognia"]')
}

function trailingCount(text: string | null): number {
  const match = /(\d+)\s*$/.exec(text ?? "")
  if (!match) throw new Error(`no trailing count in "${text}"`)
  return Number(match[1])
}

async function boot(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport)
  await page.goto("/")
  await resetCogniaDb(page)
}

test.describe("plugin workspace — desktop (1440)", () => {
  test.beforeEach(async ({ page }) => {
    await boot(page, DESKTOP)
  })

  test("renders the workspace panes with real geometry", async ({ page }) => {
    await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
    const shell = page.getByTestId("feature-shell-plugins")
    await expect(shell).toBeVisible({ timeout: 15_000 })
    await expect(shell.locator('[data-slot="feature-page-header"]')).toHaveAttribute(
      "data-variant",
      "management"
    )

    // Nav rail, center pane, and library content all laid out.
    const nav = page.getByTestId("plugin-nav-library")
    const center = page.getByTestId("feature-shell-plugins-center")
    await expect(nav).toBeVisible()
    await expect(center).toBeVisible()
    await expect(page.getByTestId("plugin-library-pane")).toBeVisible()

    // Geometry, not class names: the nav rail sits left of the center pane
    // and the center gets the majority of the width.
    const navBox = (await nav.boundingBox())!
    const centerBox = (await center.boundingBox())!
    expect(navBox.x + navBox.width).toBeLessThanOrEqual(centerBox.x + 1)
    expect(centerBox.width).toBeGreaterThan(navBox.width)

    // The capability facets share the nav rail, under the section rows, so a
    // desktop window spends one column of chrome before the list, not two.
    const facets = page.getByTestId("plugin-nav-capability-facets")
    await expect(facets).toBeVisible()
    const facetsBox = (await facets.boundingBox())!
    expect(facetsBox.width).toBeGreaterThanOrEqual(150)
    expect(facetsBox.x + facetsBox.width).toBeLessThanOrEqual(centerBox.x + 1)
    expect(facetsBox.y).toBeGreaterThanOrEqual(navBox.y + navBox.height)
    await expect(page.getByTestId("plugin-category-sheet-trigger")).toHaveCount(0)

    // The detail pane takes room only while it has a plugin to show.
    const detail = page.getByTestId("plugin-detail-header")
    await expect(detail).toHaveCount(0)
    await page.getByTestId("plugin-library-row-cognia-browser-tools").click()
    await expect(detail).toBeVisible()
    const narrowed = (await center.boundingBox())!
    const detailBox = (await detail.boundingBox())!
    expect(narrowed.width).toBeLessThan(centerBox.width)
    expect(detailBox.x).toBeGreaterThanOrEqual(narrowed.x + narrowed.width - 1)
    await page.keyboard.press("Escape")
    await expect(detail).toHaveCount(0)
  })

  // Exactly one door to the capability axis at every width: the nav rail's
  // facets from 1024px, the "Categories" sheet below it. The widths straddle
  // that line, where an earlier layout showed neither.
  for (const width of [1000, 1024, 1280, 1440]) {
    test(`capability filtering works at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
      await expect(page.getByTestId("plugin-library-pane")).toBeVisible({ timeout: 15_000 })
      await expect(libraryRows(page).first()).toBeVisible()

      const rail = page.getByTestId("plugin-nav-capability-facets")
      const sheetTrigger = page.getByTestId("plugin-category-sheet-trigger")
      if (width >= 1024) {
        await expect(rail).toBeVisible()
        await expect(sheetTrigger).toHaveCount(0)
      } else {
        await expect(rail).toHaveCount(0)
        await expect(sheetTrigger).toBeVisible()
        await sheetTrigger.click()
      }

      // Reachable is not enough: the facet has to filter to what it counts.
      const all = facetRows(page).first()
      await expect(all).toHaveAttribute("aria-pressed", "true")
      const total = trailingCount(await all.textContent())
      const facet = facetRows(page).nth(1)
      const matching = trailingCount(await facet.textContent())
      expect(matching).toBeGreaterThan(0)
      expect(matching).toBeLessThan(total)
      await facet.click()
      await expect(page.getByTestId("plugin-library-head")).toContainText(
        new RegExp(`(^|\\D)${matching}(\\D|$)`)
      )
      await expect(page.getByTestId("plugin-active-filters")).toBeVisible()
    })
  }

  test("a squeezed list keeps its facets, and a narrower window swaps them for the sheet", async ({
    page,
  }) => {
    await page.goto("/plugins?section=library&plugin=cognia-browser-tools", {
      waitUntil: "domcontentloaded",
    })
    await expect(page.getByTestId("plugin-detail-header")).toBeVisible({ timeout: 15_000 })
    const center = page.getByTestId("feature-shell-plugins-center")
    const facets = page.getByTestId("plugin-nav-capability-facets")
    const sheetTrigger = page.getByTestId("plugin-category-sheet-trigger")
    await expect(facets).toBeVisible()
    const before = (await center.boundingBox())!

    // Drag the detail-pane handle left. The facets sit in the nav rail, so the
    // center pane's width must not decide whether they can be reached.
    const box = (await page.locator('[role="separator"]').last().boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x - 420, box.y + box.height / 2, { steps: 12 })
    await page.mouse.up()
    await expect
      .poll(async () => (await center.boundingBox())!.width)
      .toBeLessThan(before.width - 100)
    await expect(facets).toBeVisible()
    await expect(sheetTrigger).toHaveCount(0)

    // Below 1024px the rail folds away and the detail pane becomes an overlay.
    await page.setViewportSize({ width: 1000, height: 900 })
    await expect(facets).toHaveCount(0)
    await expect(sheetTrigger).toHaveCount(1)
  })

  test("?section=governance&gov=permissions renders the governance pane", async ({ page }) => {
    await page.goto("/plugins?section=governance&gov=permissions", {
      waitUntil: "domcontentloaded",
    })
    await expect(page.getByTestId("plugin-governance-pane")).toBeVisible({ timeout: 15_000 })
    // The library pane must NOT be mounted — the section switch is real.
    await expect(page.getByTestId("plugin-library-pane")).toHaveCount(0)
  })

  test("legacy ?tab= deep links rewrite to the canonical section vocabulary", async ({ page }) => {
    await page.goto("/plugins?tab=permissions", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("plugin-governance-pane")).toBeVisible({ timeout: 15_000 })
    await expect(page).toHaveURL(/section=governance/)
    await expect(page).toHaveURL(/gov=permissions/)

    await page.goto("/plugins?tab=browse", { waitUntil: "domcontentloaded" })
    await expect(page).toHaveURL(/section=discover/, { timeout: 15_000 })
  })

  test("discover section lists the marketplace and searches it", async ({ page }) => {
    await page.goto("/plugins?section=discover", { waitUntil: "domcontentloaded" })
    const discover = page.getByTestId("plugin-discover-pane")
    await expect(discover).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("plugin-library-pane")).toHaveCount(0)
    const favorites = discover.getByRole("button", { name: /^Favorite / })
    await expect(favorites.nth(1)).toBeVisible()

    await page.getByTestId("plugin-discover-search").fill("Browser Tools")
    await expect(discover.getByRole("button", { name: "Favorite Browser Tools" })).toBeVisible()
    await expect(discover.getByRole("button", { name: "Favorite Appearance Demo" })).toHaveCount(0)
  })

  test("@smoke packaged plugin PNGs load in Library, details and Discover", async ({ page }) => {
    const source = "/_cognia/plugin-icons/cognia-browser-tools/assets/icon.png"
    await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
    const row = page.locator('[data-plugin-id="cognia-browser-tools"]')
    const libraryImage = row.locator(`img[src="${source}"]`)
    await expect(libraryImage).toBeVisible()
    await expect
      .poll(() => libraryImage.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0)
    await page.getByTestId("plugin-library-row-cognia-browser-tools").click()
    const detailImage = page.getByTestId("plugin-detail-header").locator(`img[src="${source}"]`)
    await expect(detailImage).toBeVisible()
    await expect
      .poll(() => detailImage.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0)
    await page.goto("/plugins?section=discover", { waitUntil: "domcontentloaded" })
    await page.getByTestId("plugin-discover-origin").click()
    await page.getByRole("option", { name: "Built-in", exact: true }).click()
    await page.getByTestId("plugin-discover-search").fill("Browser Tools")
    const discoveryImage = page
      .getByTestId("feature-shell-plugins-center")
      .locator(`img[src="${source}"]`)
    await expect(discoveryImage).toBeVisible()
    await expect
      .poll(() => discoveryImage.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0)
  })
})

test.describe("plugin workspace — mobile (375)", () => {
  test.beforeEach(async ({ page }) => {
    await boot(page, MOBILE)
  })

  test("the sections become one switch over the list; no horizontal overflow", async ({ page }) => {
    await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("plugins-mobile-body")).toBeVisible({ timeout: 15_000 })
    await expect(libraryRows(page).first()).toBeVisible()

    // The desktop shell and its nav rail are not laid out at all.
    await expect(page.getByTestId("feature-shell-plugins")).toHaveCount(0)
    await expect(page.getByTestId("plugin-nav-library")).toHaveCount(0)

    // Real responsive regression check: the page must not scroll sideways.
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    )
    expect(overflow).toBeLessThanOrEqual(0)

    // Picking Governance switches the pane for real.
    await expect(page.getByTestId("plugins-mobile-section-library")).toBeChecked()
    await page.getByTestId("plugins-mobile-section-governance").click()
    await expect(page.getByTestId("plugin-governance-pane")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("plugin-library-pane")).toHaveCount(0)
  })

  test("tapping a plugin opens its detail over the list", async ({ page }) => {
    await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
    const row = page.getByTestId("plugin-library-row-cognia-browser-tools")
    await expect(row).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("plugins-mobile-detail-body")).toHaveCount(0)
    await row.click()
    await expect(page.getByTestId("plugins-mobile-detail-body")).toBeVisible()
    await expect(page.getByTestId("plugin-detail-header")).toBeVisible()
  })

  test("the capability facets live in the Categories sheet", async ({ page }) => {
    await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("plugin-library-pane")).toBeVisible({ timeout: 15_000 })
    // On a phone the facets must not take layout space; the sheet holds them.
    await expect(page.getByTestId("plugin-category-facets")).toHaveCount(0)
    await page.getByTestId("plugin-category-sheet-trigger").click()
    await expect(page.getByTestId("plugin-category-facets")).toBeVisible()
    const facet = facetRows(page).nth(1)
    const matching = trailingCount(await facet.textContent())
    await facet.click()
    await expect(page.getByTestId("plugin-category-facets")).toHaveCount(0)
    await expect(page.getByTestId("plugin-library-count")).toContainText(String(matching))
  })
})

test.describe("settings → plugins launcher", () => {
  test.beforeEach(async ({ page }) => {
    await boot(page, DESKTOP)
  })

  test("renders live status badges and canonical workspace links", async ({ page }) => {
    // The old spec swept 4 governance sub-tabs (?pluginsTab=…) that no
    // longer exist — Settings → Plugins is now a compact launcher into the
    // /plugins workspace.
    await page.goto("/settings?section=plugins", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("plugins-section-badges")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole("link", { name: /open.*workspace/i })).toHaveAttribute(
      "href",
      "/plugins?section=library"
    )
    await expect(page.getByRole("link", { name: /governance/i })).toHaveAttribute(
      "href",
      "/plugins?section=governance&gov=permissions"
    )
  })
})
