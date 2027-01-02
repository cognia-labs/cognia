import { expect, test } from "@/tests/e2e/fixtures/test"
import { completedOnboarding, ensureAppMounted, setCogniaSettings } from "../helpers/db-reset"

const REQUIRED_MANIFEST_FIELDS = ["id", "name", "display", "start_url", "icons"]

test.use({ serviceWorkers: "allow" })

test.describe("PWA install surface", () => {
  test("@critical serves an installable manifest with all declared assets reachable", async ({
    page,
  }) => {
    const response = await page.request.get("/manifest.webmanifest")
    expect(response.ok()).toBe(true)
    expect(response.headers()["content-type"]).toMatch(/^application\/(manifest\+)?json\b/)

    const manifest = (await response.json()) as Record<string, unknown>
    for (const field of REQUIRED_MANIFEST_FIELDS) {
      expect(manifest[field], `manifest.${field}`).toBeTruthy()
    }
    expect(manifest.display).toBe("standalone")
    expect(manifest.scope).toBe("/")

    // Every asset the manifest advertises must resolve — a 404 inside the
    // install dialog is the silent failure this spec exists to catch.
    const icons = manifest.icons as { src: string; type: string }[]
    const screenshots = (manifest.screenshots ?? []) as { src: string; type: string }[]
    expect(icons.length).toBeGreaterThan(0)
    for (const { src, type } of [...icons, ...screenshots]) {
      const asset = await page.request.get(new URL(src, response.url()).href)
      expect(asset.ok(), `manifest asset ${src}`).toBe(true)
      expect(asset.headers()["content-type"]?.split(";")[0], src).toEqual(type)
      expect((await asset.body()).byteLength, src).toBeGreaterThan(0)
    }

    // The HTML entry point links the manifest — without it nothing above is
    // ever discovered.
    await page.goto("/")
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
      "href",
      /manifest\.webmanifest/
    )
  })

  test("@critical the About install card consumes a dismissed prompt once and reflects installation", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      window.addEventListener("beforeinstallprompt", (event) => {
        if (event.isTrusted) {
          event.preventDefault()
          event.stopImmediatePropagation()
        }
      })
    })
    await ensureAppMounted(page, { onboarding: "completed" })
    await setCogniaSettings(page, completedOnboarding)
    await page.goto("/settings?section=about", { waitUntil: "domcontentloaded" })
    const card = page.getByTestId("install-app-card")
    await expect(card).toBeVisible()
    const install = card.getByRole("button", { name: "Install Cognia", exact: true })
    await expect(install).toHaveCount(0)
    const prompt = await page.evaluateHandle(() => {
      const state = { calls: 0, captured: false }
      const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
        prompt: async () => {
          state.calls++
        },
        userChoice: Promise.resolve({ outcome: "dismissed" }),
      })
      window.dispatchEvent(event)
      state.captured = event.defaultPrevented
      return state
    })
    expect(await prompt.jsonValue()).toEqual({ calls: 0, captured: true })
    await install.click()
    await expect(install).toHaveCount(0)
    expect(await prompt.jsonValue()).toEqual({ calls: 1, captured: true })
    await expect(card).toContainText("This browser cannot be prompted in-app")
    await page.evaluate(() => window.dispatchEvent(new Event("appinstalled")))
    await expect(card).toContainText("Installed — Cognia opens in its own window.")
    await expect(install).toHaveCount(0)
  })
})
