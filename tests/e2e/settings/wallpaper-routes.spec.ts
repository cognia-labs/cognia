/**
 * Contract: across the app's main routes, a busy wallpaper under every theme
 * case leaves theme text legible and paints no panel as a solid block over
 * the image — measured from real rendered pixels.
 *
 * `wallpaper-legibility.spec.ts` pins the guard itself on the wallpaper panel;
 * this sweep is the coverage half: a route whose surfaces bypass the tiers (a
 * literal `bg-sidebar` rail, a hairline grid of `bg-card` cells, a primary
 * bloom behind a hero) fails here by name. The black-and-white stripe
 * wallpaper is the worst case for both directions of contrast at once.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import {
  THEMES,
  WALLPAPERS,
  collectThemeText,
  describeSample,
  findOpaqueIslands,
  legibilityFailures,
  measureTextBackdrops,
  openRoute,
  showWallpaper,
  waitForCap,
  waitForWallpaperRoute,
  settleVisuals,
} from "../helpers/wallpaper-legibility"

const ROUTES = [
  "/",
  "/inbox/all",
  "/workflows",
  "/memory",
  "/files",
  "/conversations",
  "/projects",
  "/skills",
  "/plugins",
  "/scheduler",
  "/goals",
  "/issues",
  "/templates",
  "/squads",
  "/devices",
  "/source-control",
  "/settings?section=appearance&appearanceTab=palette",
  "/settings?section=agent-runtime",
  "/settings?section=account",
]

test.describe("wallpaper — legibility and surfaces across routes", () => {
  for (const route of ROUTES) {
    test(`${route} × all themes`, async ({ page }) => {
      await openRoute(page, route)
      const palettes = new Set<string>()
      for (const theme of THEMES) {
        await test.step(theme.name, async () => {
          await page.emulateMedia({ colorScheme: theme.colorScheme })
          await showWallpaper(page, WALLPAPERS.busy, theme)
          await waitForCap(page)
          await waitForWallpaperRoute(page)
          await expect(page).toHaveURL((url) => {
            const target = new URL(route, url)
            return (
              url.pathname === target.pathname &&
              [...target.searchParams].every(([key, value]) => url.searchParams.get(key) === value)
            )
          })
          const palette = await page.evaluate(() => {
            const root = document.documentElement
            const css = getComputedStyle(root)
            return {
              dark: root.classList.contains("dark"),
              colors: ["--foreground", "--background", "--primary"]
                .map((token) => css.getPropertyValue(token))
                .join("|"),
            }
          })
          expect(palette.dark).toBe(theme.colorScheme === "dark")
          expect(palettes.has(palette.colors), `distinct palette for ${theme.name}`).toBe(false)
          palettes.add(palette.colors)

          const islands = await findOpaqueIslands(page)
          expect(
            islands.map((i) => `${i.token} ${i.width}×${i.height} ${i.label}`),
            `solid panels over the wallpaper on ${route} × ${theme.name}`
          ).toEqual([])

          const samples = await collectThemeText(page)
          expect(samples.length, `theme text on ${route} × ${theme.name}`).toBeGreaterThan(0)
          const failures = legibilityFailures(await measureTextBackdrops(page, samples))
          expect(
            failures.map(describeSample),
            `text below target on ${route} × ${theme.name}`
          ).toEqual([])
        })
      }
    })
  }
})

/**
 * Overlays are portaled to <body>, outside every wallpaper target, and only sit
 * over the image under the document-wide scopes. They paint the overlay tier
 * (the most opaque one) with a regular blur; this pins that text inside them
 * stays legible over the busy wallpaper too.
 */
const OVERLAYS: ReadonlyArray<{
  name: string
  route: string
  open: (page: import("@playwright/test").Page) => Promise<void>
  within: string
}> = [
  {
    name: "command palette",
    route: "/",
    open: async (page) => {
      await page.keyboard.press("ControlOrMeta+k")
      await page.getByTestId("global-search-dialog").waitFor()
    },
    within: '[data-testid="global-search-dialog"]',
  },
  {
    name: "dropdown menu",
    route: "/scheduler",
    open: async (page) => {
      await page.locator('[data-slot="dropdown-menu-trigger"]').first().click()
      await page.locator('[data-slot="dropdown-menu-content"]').waitFor()
    },
    within: '[data-slot="dropdown-menu-content"]',
  },
]

test.describe("wallpaper — legibility inside overlays", () => {
  for (const overlay of OVERLAYS) {
    for (const theme of THEMES) {
      test(`${overlay.name} × ${theme.name}`, async ({ page }) => {
        await openRoute(page, overlay.route)
        await page.emulateMedia({ colorScheme: theme.colorScheme })
        await showWallpaper(page, WALLPAPERS.busy, theme)
        await waitForCap(page)
        await waitForWallpaperRoute(page)
        await overlay.open(page)
        // Let the open animation finish before the pixels are read.
        await settleVisuals(page)

        const samples = await collectThemeText(page, overlay.within)
        expect(samples.length, `${overlay.name} should show theme text`).toBeGreaterThan(0)
        const failures = legibilityFailures(await measureTextBackdrops(page, samples))
        expect(
          failures.map(describeSample),
          `text below target in the ${overlay.name} × ${theme.name}`
        ).toEqual([])
      })
    }
  }
})
