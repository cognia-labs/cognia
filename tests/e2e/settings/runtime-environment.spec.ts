/**
 * Contract (ADR-0182, ADR-0221):
 * a browser with no paired host → `?section=image-catalog` deep link → the
 * settings shell refuses the section and names both places that run a sandbox
 * pool — the desktop app, or a paired host — without mounting the catalog
 * (which would ask a host that is not there) and without redirecting away from
 * the address the user asked for.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { resetCogniaDb, setCogniaSettings, waitForTestGlobals } from "../helpers/db-reset"

// `settings.hostUnavailableSectionBody`: ADR-0221 gave the desktop a sandbox
// pool, so the catalog is no longer something only a server can open.
const HOST_UNAVAILABLE_BODY =
  "This section administers a capability the host you are connected to doesn't provide — it needs the desktop app, or a paired host that runs it. Open Cognia there to use it."

test.describe("settings — runtime environment image catalog", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await resetCogniaDb(page)
    await page.goto("about:blank")
    await page.goto("/", { waitUntil: "domcontentloaded" })
    await waitForTestGlobals(page, 30_000)
    // A fresh profile reads as a first run; this spec is about Settings.
    await setCogniaSettings(page, { onboardingDismissedAt: Date.now() })
  })

  test("explains where the image catalog can be opened, and keeps the deep link", async ({
    page,
  }) => {
    await page.goto("/settings?section=image-catalog", { waitUntil: "domcontentloaded" })

    await expect(page.getByText("Not available on this host")).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText(HOST_UNAVAILABLE_BODY)).toBeVisible()
    // Pairing a desktop does open it, so neither narrower refusal may show.
    await expect(page.getByText("Desktop app only")).toHaveCount(0)
    await expect(page.getByText(/only a Cognia server deployment runs/)).toHaveCount(0)
    await expect(page.getByTestId("image-catalog-section")).toHaveCount(0)
    expect(new URL(page.url()).searchParams.get("section")).toBe("image-catalog")
  })
})
