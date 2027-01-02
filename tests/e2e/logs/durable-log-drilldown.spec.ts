/**
 * Browser E2E: durable structured-log investigation contract.
 *
 * The entries are inserted at the production IndexedDB transport boundary;
 * the owning /logs route must fetch them through useLogStream, filter them,
 * restore the shareable query after reload, and correlate related entries in
 * the real detail panel.
 */

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"

import { ensureAppMounted, readDexieRow, seedDexieRows } from "../helpers/db-reset"

const SEARCH_TERM = "E2E_RELEASE_TRACE"
const TRACE_ID = "trace-e2e-release-investigation"
const ERROR_LOG_ID = "log-e2e-release-error"
const ERROR_MESSAGE = `${SEARCH_TERM} deployment verification failed`
const RECOVERY_MESSAGE = `${SEARCH_TERM} rollback completed`

interface PersistedLog {
  id: string
  timestamp: string
  level: "info" | "warn" | "error"
  message: string
  module: string
  traceId?: string
  sessionId?: string
  runtime?: "browser"
  origin?: "frontend"
  data?: Record<string, unknown>
  stack?: string
  tags?: string[]
}

async function seedPersistedLogs(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const databases = await indexedDB.databases()
        return databases.some((database) => database.name === "cognia-logs")
      })
    )
    .toBe(true)

  const now = Date.now()
  const logs: PersistedLog[] = [
    {
      id: ERROR_LOG_ID,
      timestamp: new Date(now - 3_000).toISOString(),
      level: "error",
      message: ERROR_MESSAGE,
      module: "release.verifier",
      traceId: TRACE_ID,
      sessionId: "session-e2e-release",
      runtime: "browser",
      origin: "frontend",
      data: {
        deployId: "deploy-e2e-42",
        releaseStage: "verification",
        retryable: true,
      },
      stack:
        "Error: deployment verification failed\n    at verifyRelease (/app/release/verifier.ts:42:7)",
      tags: ["release", "e2e"],
    },
    {
      id: "log-e2e-release-recovery",
      timestamp: new Date(now - 2_000).toISOString(),
      level: "warn",
      message: RECOVERY_MESSAGE,
      module: "release.rollback",
      traceId: TRACE_ID,
      sessionId: "session-e2e-release",
      runtime: "browser",
      origin: "frontend",
      data: { deployId: "deploy-e2e-42", restored: true },
      tags: ["release", "recovery"],
    },
    {
      id: "log-e2e-unrelated",
      timestamp: new Date(now - 1_000).toISOString(),
      level: "info",
      message: "Background cache refresh completed",
      module: "cache.refresh",
      runtime: "browser",
      origin: "frontend",
    },
  ]

  const store = { db: "cognia-logs", table: "logs" }
  await seedDexieRows(page, { logs }, store.db)
  const stored = await Promise.all(
    logs.map(({ id }) => readDexieRow<PersistedLog>(page, { ...store, key: id }))
  )
  expect(stored.map((row) => row?.id)).toEqual(logs.map((row) => row.id))
}

test.describe("logs — durable investigation", () => {
  test("restores a search and correlates related entries in the detail panel", async ({ page }) => {
    await ensureAppMounted(page, { onboarding: "completed" })
    await seedPersistedLogs(page)

    await page.goto("/logs", { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("logs-page-header")).toBeVisible()
    await expect(page.getByTestId("logs-page-header")).toHaveAttribute("data-variant", "management")
    await expect(page.getByRole("heading", { name: "Logs and diagnostics" })).toBeVisible()

    const search = page.getByRole("combobox", { name: "Search logs..." })
    await search.fill(SEARCH_TERM)
    await expect(page).toHaveURL(new RegExp(`q=${SEARCH_TERM}`))

    const matchingRows = page.getByTestId("log-entry-row")
    await expect(matchingRows).toHaveCount(2)
    await expect(page.getByTestId("log-panel-level-all")).toHaveText(/All\s*2$/)
    await expect(page.getByTestId("log-panel-level-error")).toHaveText(/Error\s*1$/i)
    await expect(page.getByTestId("log-panel-level-warn")).toHaveText(/Warn(ing)?\s*1$/i)
    await expect(page.getByTestId("log-panel-log-rate")).toContainText("logs/min")
    await expect(matchingRows.filter({ hasText: "Background cache refresh" })).toHaveCount(0)

    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(search).toHaveValue(SEARCH_TERM)
    await expect(page.getByTestId("log-entry-row")).toHaveCount(2)

    const errorRow = page.getByTestId("log-entry-row").filter({ hasText: ERROR_MESSAGE })
    await expect(errorRow).toHaveAttribute("data-level", "error")
    await errorRow.press("Enter")
    await expect(errorRow).toHaveAttribute("aria-selected", "true")

    await expect(page).toHaveURL(/detail=1/)
    await expect(page).toHaveURL(new RegExp(`sel=${ERROR_LOG_ID}`))
    const detail = page.getByRole("heading", { name: "Log Detail" }).locator("xpath=../../..")
    await expect(detail).toContainText(ERROR_MESSAGE)
    await expect(detail).toContainText("release.verifier")
    await expect(detail).toContainText(TRACE_ID)
    await expect(detail).toContainText("deploy-e2e-42")
    await expect(detail).toContainText("verifyRelease")

    const related = page.getByTestId("related-log-log-e2e-release-recovery")
    await expect(related).toContainText(RECOVERY_MESSAGE)
    await related.click()
    await expect(detail).toContainText(RECOVERY_MESSAGE)
    await expect(detail).toContainText("release.rollback")
  })
})
