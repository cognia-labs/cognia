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
 * Desktop keeps capabilities in the navigation pane when details open.
 * Tablets use a navigation sheet and phones use a section picker.
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb } from "../helpers/db-reset"

const DESKTOP = { width: 1440, height: 900 }
const TABLET = { width: 1000, height: 900 }
const MOBILE = { width: 375, height: 812 }

async function boot(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport)
  await page.goto("/")
  await resetCogniaDb(page)
}

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  )
  expect(overflow).toBeLessThanOrEqual(0)
}

async function checkToolsFilter(page: Page, layout: "rail" | "sheet") {
  const rail = page.getByTestId("plugin-nav-capability-facets")
  const trigger = page.getByTestId("plugin-category-sheet-trigger")
  const library = page.getByRole("list", { name: "Installed plugins" })
  const browser = library.getByRole("button", { name: "Browser Tools", exact: true })
  const appearance = library.getByRole("button", { name: "Appearance Demo", exact: true })
  await expect(browser).toBeVisible()
  await expect(appearance).toBeVisible()
  await expect(layout === "rail" ? rail : trigger).toBeVisible()
  await expect(layout === "rail" ? trigger : rail).toHaveCount(0)

  const facets = page.getByRole("group", { name: "By capability" })
  if (layout === "sheet") await trigger.click()
  const tools = facets.getByRole("button", { name: /^Tools\b/ })
  await tools.click()
  if (layout === "sheet") await expect(facets).toBeHidden()
  await expect(appearance).toHaveCount(0)
  await expect(browser).toBeVisible()

  if (layout === "sheet") await trigger.click()
  await expect(tools).toHaveAttribute("aria-pressed", "true")
  await facets.getByRole("button", { name: /^All capabilities\b/ }).click()
  if (layout === "sheet") await expect(facets).toBeHidden()
  await expect(appearance).toBeVisible()
  await expect(browser).toBeVisible()
}

test.describe("plugin workspace — desktop (1440)", () => {
  test.beforeEach(async ({ page }) => {
    await boot(page, DESKTOP)
  })

  test("lays out the navigation and its capability filters beside the library", async ({
    page,
  }) => {
    await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
    const shell = page.getByTestId("feature-shell-plugins")
    await expect(shell).toBeVisible({ timeout: 15_000 })
    await expect(shell.locator('[data-slot="feature-page-header"]')).toHaveAttribute(
      "data-variant",
      "management"
    )

    // Nav sidebar, center pane, and library content all laid out.
    const nav = page.getByTestId("plugin-nav-library")
    const center = page.getByTestId("feature-shell-plugins-center")
    await expect(nav).toBeVisible()
    await expect(center).toBeVisible()
    await expect(page.getByTestId("plugin-library-pane")).toBeVisible()

    // Geometry, not class names: the nav rail sits left of the center pane
    // and the center gets the majority of the width.
    const navBox = await nav.boundingBox()
    const centerBox = await center.boundingBox()
    expect(navBox).not.toBeNull()
    expect(centerBox).not.toBeNull()
    expect(navBox!.x + navBox!.width).toBeLessThanOrEqual(centerBox!.x + 1)
    expect(centerBox!.width).toBeGreaterThan(navBox!.width)

    const rail = page.getByTestId("plugin-nav-capability-facets")
    await expect(rail).toBeVisible()
    const railBox = await rail.boundingBox()
    expect(railBox).not.toBeNull()
    expect(railBox!.width).toBeGreaterThanOrEqual(150)
    expect(railBox!.x + railBox!.width).toBeLessThanOrEqual(centerBox!.x + 1)
    await expect(page.getByTestId("plugin-category-sheet-trigger")).not.toBeVisible()
    await expectNoHorizontalOverflow(page)
  })

  for (const width of [1024, 1280, 1440]) {
    test(`capability filtering is reachable at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
      await expect(page.getByTestId("plugin-library-pane")).toBeVisible({ timeout: 15_000 })

      await checkToolsFilter(page, "rail")
      await expectNoHorizontalOverflow(page)
    })
  }

  test("the navigation filters stay usable when details narrow the library", async ({ page }) => {
    await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
    const shell = page.getByTestId("feature-shell-plugins")
    const center = shell.getByTestId("feature-shell-plugins-center")
    const handles = shell.locator('[data-slot="resizable-handle"]')
    await expect(page.getByTestId("plugin-library-pane")).toBeVisible({ timeout: 15_000 })
    await expect(handles).toHaveCount(1)
    await page.getByTestId("plugin-library-row-cognia-browser-tools").click()
    await expect(shell.getByTestId("plugin-detail-header")).toBeVisible()
    await expect(handles).toHaveCount(2)

    const width = await center.evaluate((node) => node.clientWidth)
    const box = await handles.last().boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await page.mouse.down()
    await page.mouse.move(box!.x - 420, box!.y + box!.height / 2, { steps: 12 })
    await page.mouse.up()

    await expect.poll(() => center.evaluate((node) => node.clientWidth)).toBeLessThan(width)
    await checkToolsFilter(page, "rail")
    await expectNoHorizontalOverflow(page)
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

  test("Discover scrolls and narrows the built-in catalog by search", async ({ page }) => {
    await page.goto("/plugins?section=discover", { waitUntil: "domcontentloaded" })
    const pane = page.getByTestId("plugin-discover-pane")
    await expect(pane).toBeVisible({ timeout: 15_000 })
    const source = page.getByRole("combobox", { name: "Source" })
    await source.click()
    await page.getByRole("option", { name: "Built-in", exact: true }).click()
    await expect(source).toHaveText("Built-in")
    const browser = pane.getByRole("button", { name: /^Browser Tools .*cognia-browser-tools$/ })
    const appearance = pane.getByRole("button", {
      name: /^Appearance Demo .*cognia-appearance-demo$/,
    })
    await expect(browser).toBeVisible()
    await expect(appearance).toBeVisible()
    await pane.hover()
    await page.mouse.wheel(0, 650)
    await expect.poll(() => pane.evaluate((node) => node.scrollTop)).toBeGreaterThan(0)

    const search = page.getByRole("searchbox", { name: /Search the marketplace/ })
    await search.fill("Browser Tools")
    await expect(appearance).toHaveCount(0)
    await expect(browser).toBeVisible()
    await search.clear()
    await expect(appearance).toBeVisible()
    await expectNoHorizontalOverflow(page)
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

test.describe("plugin workspace — tablet (1000)", () => {
  test.beforeEach(async ({ page }) => {
    await boot(page, TABLET)
  })

  test("capability filtering is reachable at 1000px and survives an empty search", async ({
    page,
  }) => {
    await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("plugin-library-pane")).toBeVisible({ timeout: 15_000 })
    await checkToolsFilter(page, "sheet")
    const search = page.getByRole("searchbox", { name: /Search plugins/ })
    await search.fill("no-matching-built-in-plugin")
    const empty = page.getByTestId("plugin-library-no-match")
    await expect(empty).toBeVisible()
    await expect(page.getByRole("button", { name: "Categories", exact: true })).toHaveCount(1)
    await empty.getByRole("button", { name: "Clear filters" }).click()
    await expect(search).toHaveValue("")
    await expect(page.getByTestId("plugin-library-row-cognia-browser-tools")).toBeVisible()
    await expectNoHorizontalOverflow(page)
  })

  test("keeps the selected plugin and detail tab across tablet and phone layouts", async ({
    page,
  }) => {
    await page.goto("/plugins?plugin=cognia-browser-tools&subtab=configure", {
      waitUntil: "domcontentloaded",
    })
    const tablet = page.getByRole("dialog", { name: "Plugin detail" })
    const phone = page.getByRole("dialog", { name: "Browser Tools" })
    const configure = page.getByRole("tab", { name: "Configure", selected: true })
    await expect(tablet).toBeVisible({ timeout: 15_000 })
    await expect(tablet.getByTestId("plugin-detail-header")).toContainText("Browser Tools")
    await expect(configure).toBeVisible()
    await expect(page).toHaveURL(/\/plugins\/?$/)

    await page.setViewportSize(MOBILE)
    await expect(phone).toBeVisible()
    await expect(configure).toBeVisible()

    await page.setViewportSize(TABLET)
    await expect(tablet).toBeVisible()
    await expect(tablet.getByTestId("plugin-detail-header")).toContainText("Browser Tools")
    await expect(configure).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(tablet).toBeHidden()
    await page.setViewportSize(MOBILE)
    await expect(page.getByRole("radio", { name: "Library" })).toBeChecked()
    await expect(phone).toHaveCount(0)
  })

  test("the navigation sheet switches from Library to Governance", async ({ page }) => {
    await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("plugin-library-pane")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("plugin-nav-library")).toHaveCount(0)
    await page.getByRole("button", { name: "Open Library" }).click()
    const dialog = page.getByRole("dialog", { name: "Library" })
    await dialog.getByRole("button", { name: "Governance" }).click()
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    await expect(page.getByTestId("plugin-governance-pane")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("plugin-library-pane")).toHaveCount(0)
    await expectNoHorizontalOverflow(page)

    await page.setViewportSize(MOBILE)
    const mobile = page.getByTestId("plugins-mobile-body")
    await expect(mobile.getByRole("radio", { name: "Governance" })).toBeChecked()
    await expect(mobile.getByTestId("plugin-governance-pane")).toBeVisible()
    await expectNoHorizontalOverflow(page)

    await page.setViewportSize(TABLET)
    await expect(mobile).toHaveCount(0)
    await expect(page.getByTestId("plugin-governance-pane")).toBeVisible()
    await expect(page.getByTestId("plugin-library-pane")).toHaveCount(0)
    await expectNoHorizontalOverflow(page)
  })
})

test.describe("plugin workspace — mobile (375)", () => {
  test.beforeEach(async ({ page }) => {
    await boot(page, MOBILE)
  })

  test("the section picker switches panes without horizontal overflow", async ({ page }) => {
    await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
    const mobile = page.getByTestId("plugins-mobile-body")
    await expect(mobile.getByTestId("plugin-library-pane")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("plugin-nav-library")).toHaveCount(0)
    const sections = mobile.getByRole("radiogroup", { name: "Plugin sections" })
    await expect(sections.getByRole("radio", { name: "Library" })).toBeChecked()
    await expectNoHorizontalOverflow(page)
    const governance = sections.getByRole("radio", { name: "Governance" })
    await governance.click()
    await expect(governance).toBeChecked()
    await expect(mobile.getByTestId("plugin-governance-pane")).toBeVisible()
    await expect(page.getByTestId("plugin-library-pane")).toHaveCount(0)
    await expectNoHorizontalOverflow(page)
  })

  test("the Categories sheet filters the phone library", async ({ page }) => {
    await page.goto("/plugins?section=library", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("plugin-library-pane")).toBeVisible({ timeout: 15_000 })
    await checkToolsFilter(page, "sheet")
    await expectNoHorizontalOverflow(page)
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
