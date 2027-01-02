import { expect, test } from "@/tests/e2e/fixtures/test"
import { ensureAppMounted, readDexieRow } from "../helpers/db-reset"

test.describe("performance — progressive diagnostic workspace", () => {
  test("keeps Renderer and captures available without a selected host", async ({ page }) => {
    await ensureAppMounted(page, { entry: "/performance", onboarding: "completed" })

    await expect(page.getByTestId("performance-dashboard")).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole("tab", { name: "Overview" })).toBeVisible()
    // The rail charts what this browser measures and explains the missing host.
    await expect(page.getByTestId("perf-rail-renderer")).toBeVisible()
    await expect(page.getByTestId("perf-rail-host-empty")).toBeVisible()
    await expect(page.getByTestId("perf-overview-graph")).toBeVisible()

    // Source details live on Diagnose; the tab is in the URL.
    await page.getByRole("tab", { name: "Diagnose" }).click()
    await expect(page).toHaveURL(/tab=diagnose/)
    await expect(page.getByText("Local Renderer", { exact: true }).first()).toBeVisible()
    await expect(page.getByTestId("perf-renderer-timings")).toBeVisible()
    await expect(page.getByTestId("perf-host-unavailable-hotspots")).toBeVisible()

    await page.getByRole("tab", { name: "Captures" }).click()
    await expect(page.getByTestId("perf-captures-tab")).toBeVisible()
    await expect(page.getByRole("button", { name: "Start capture" })).toBeVisible()
    await page.getByRole("combobox", { name: "Capture source" }).click()
    await expect(page.getByRole("option", { name: "Selected host (not connected)" })).toBeDisabled()
  })

  test("deep-links to a tab and section", async ({ page }) => {
    await ensureAppMounted(page, {
      entry: "/performance?tab=resources&resource=managed",
      onboarding: "completed",
    })
    await expect(page.getByTestId("perf-host-unavailable-managed")).toBeVisible({ timeout: 30_000 })
  })

  test("releases live Renderer demand when navigating to logs in the same document", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const active = new Set<PerformanceObserver>()
      const { observe, disconnect } = PerformanceObserver.prototype
      PerformanceObserver.prototype.observe = function (options) {
        observe.call(this, options)
        if (options?.entryTypes?.includes("measure")) active.add(this)
      }
      PerformanceObserver.prototype.disconnect = function () {
        active.delete(this)
        disconnect.call(this)
      }
      Object.defineProperty(window, "__e2eMeasureObservers", { get: () => active.size })
    })
    await ensureAppMounted(page, { entry: "/performance?tab=diagnose", onboarding: "completed" })
    const logs = page.getByTestId("perf-diagnose-logs")
    await expect(logs).toBeVisible()
    const sample = () =>
      page.evaluate(() => {
        const current = window as Window & {
          __COGNIA_PERF_DOCUMENT_ID__?: string
          __e2eMeasureObservers?: number
        }
        return { id: current.__COGNIA_PERF_DOCUMENT_ID__, observers: current.__e2eMeasureObservers }
      })
    await expect.poll(sample).toEqual({ id: expect.any(String), observers: 1 })
    const { id } = await sample()
    await logs.click()
    await expect(page.getByTestId("logs-page-header")).toBeVisible()
    await expect.poll(sample).toEqual({ id, observers: 0 })
    await page.goBack()
    await expect(logs).toBeVisible()
    await expect.poll(sample).toEqual({ id, observers: 1 })
  })

  test("records, reopens and removes a local Renderer capture with samples", async ({ page }) => {
    await ensureAppMounted(page, { entry: "/performance?tab=captures", onboarding: "completed" })
    await page.getByTestId("perf-capture-start").click()
    await expect(page.getByTestId("perf-capture-elapsed")).toHaveText(/Elapsed [1-9]\d*s/)
    await page.getByTestId("perf-capture-stop").click()
    const entry = page.getByTestId("perf-capture-library").getByRole("listitem")
    await expect(entry).toContainText("Ready")
    await expect(entry).toContainText(/\b[1-9]\d* frames?\b/)
    const capture = await entry.getAttribute("data-testid")
    expect(capture).toMatch(/^perf-capture-.+/)
    const captureId = capture!.slice("perf-capture-".length)
    const storedId = () =>
      readDexieRow<string>(page, { table: "performanceCaptures", key: captureId, keyOnly: true })
    await expect.poll(storedId).toBe(captureId)

    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(entry).toHaveAttribute("data-testid", capture!)
    await expect(entry).toContainText("Ready")
    await entry.getByTestId(/^perf-capture-delete-/).click()
    const dialog = page.getByRole("alertdialog")
    await dialog.getByTestId("perf-capture-delete-confirm").click()
    // The modal hides list items from role queries until the transaction settles.
    await expect(dialog).toBeHidden()
    await expect.poll(storedId).toBeUndefined()
    const empty = page.getByText("No captures are stored for this target.", { exact: true })
    await expect(empty).toBeVisible()
    await expect(entry).toHaveCount(0)
    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("perf-capture-start")).toBeEnabled()
    await expect(empty).toBeVisible()
    await expect(storedId()).resolves.toBeUndefined()
    await expect(entry).toHaveCount(0)
  })
})
