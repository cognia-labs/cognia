import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile, readDexieRow, waitForTestGlobals } from "../helpers/db-reset"

test.describe("mobile — discover page", () => {
  test.beforeEach(async ({ page, browserName }) => {
    const platform = browserName === "webkit" ? "ios" : "android"
    await bootstrapStandaloneMobile(page, platform)
    await page.goto("/discover")
    await waitForTestGlobals(page, 30_000, true)
    const activePlatform = await page.evaluate(() =>
      (window as typeof window & { Capacitor: { getPlatform(): string } }).Capacitor.getPlatform()
    )
    expect(activePlatform).toBe(platform)
  })

  test("switches between character, group, skill and twin categories", async ({ page }) => {
    const categories = page.getByRole("tablist", { name: "Discover categories" })
    for (const name of ["Characters", "Group chats", "Skills", "Twin ingest", "Twin drafts"]) {
      const tab = categories.getByRole("tab", { name, exact: true })
      await expect(tab).toBeVisible()
      await tab.click()
      await expect(tab).toHaveAttribute("aria-selected", "true")
    }
  })

  test("standalone Discover keeps plugin search and filters in sync with local switches", async ({
    page,
  }) => {
    await page.getByRole("tab", { name: /^Plugins\b/i }).click()

    const office = page.getByRole("switch", { name: /cognia-office\b/ })
    const templates = page.getByRole("switch", { name: /cognia-prompt-templates\b/ })
    await expect(office).toBeChecked()
    await expect(templates).toBeChecked()

    const search = page.getByRole("textbox", { name: "Search discover" })
    await search.fill("cognia-prompt-templates")
    await expect(office).toHaveCount(0)
    await expect(templates).toBeChecked()
    await templates.click()
    await expect(templates).not.toBeChecked()
    await expect
      .poll(async () => {
        const row = await readDexieRow<{ lifecycle?: { intent: string } }>(page, {
          table: "plugins",
          key: "cognia-prompt-templates",
        })
        return row?.lifecycle?.intent
      })
      .toBe("disabled")

    await page.reload()
    await waitForTestGlobals(page, 30_000, true)
    await expect(templates).toBeVisible()
    await expect(templates).not.toBeChecked()
    await expect(office).toBeChecked()
    await page.getByRole("button", { name: "Sort & filter" }).click()
    await page.getByRole("radio", { name: "Enabled", exact: true }).click()
    await page.keyboard.press("Escape")
    await expect(templates).toHaveCount(0)
    await expect(office).toBeChecked()
  })

  test("a theme enabled in Discover keeps the full pack and motion preference after reload", async ({
    page,
  }) => {
    await page.getByRole("tab", { name: /^Plugins\b/i }).click()
    await page.getByRole("textbox", { name: "Search discover" }).fill("cognia-genshin-theme")
    const theme = page.getByRole("switch", { name: /cognia-genshin-theme\b/ })
    await expect(theme).not.toBeChecked()
    await theme.click()
    await expect(theme).toBeChecked()

    const settings = () => readDexieRow(page, { table: "settings", key: "singleton" })
    await page.goto("/me/appearance?appearanceTab=a11y")
    await waitForTestGlobals(page, 30_000, true)
    const reducedMotion = page.getByRole("switch", { name: "Reduce motion", exact: true })
    await expect(reducedMotion).toBeVisible()
    if (!(await reducedMotion.isChecked())) await reducedMotion.click()
    await expect.poll(settings).toMatchObject({ motion: { reduce: true } })

    await page.goto("/me/appearance?appearanceTab=library")
    await waitForTestGlobals(page, 30_000, true)
    const apply = page.getByRole("button", { name: /Quiet Thunder/i })
    await apply.click()
    const expected = {
      activeThemePackId: "cognia-genshin-theme.raiden-rain",
      background: {
        enabled: true,
        activeId: "plugin-cognia-genshin-theme-raiden-shogun-rain-veranda",
      },
      density: { preset: "adventurer-journal" },
      radius: { base: 0.5 },
      motion: { reduce: true },
    }
    await expect.poll(settings).toMatchObject(expected)

    await page.reload()
    await waitForTestGlobals(page, 30_000, true)
    await expect(apply).toBeVisible()
    await expect.poll(settings).toMatchObject(expected)
    await expect(page.locator("body")).toHaveAttribute("data-bg-enabled", "true")
    await expect
      .poll(() => page.evaluate(() => document.body.style.getPropertyValue("--app-bg-image")))
      .toContain("raiden-shogun-rain-veranda.webp")
  })
})
