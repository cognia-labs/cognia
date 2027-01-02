/**
 * Web E2E: desktop region picker non-desktop boundary (A1) and real-browser
 * composer draft-staging contract (A6).
 *
 * Proves in a real Chromium browser:
 * - A1 web boundary: non-Tauri shells hide the region picker in the Composer
 *   `+` attach menu and in Settings → Desktop, and report `platformSupported:
 *   false`.
 * - A6 queue-to-draft delivery: delivering a capture + `desktopElement`
 *   reference while on `/settings` (no mounted composer) queues into the
 *   target conversation and hydrates into the Composer through the real
 *   `acceptFiles` gate upon SPA navigation back to `/`, without leaking into
 *   other conversations, while enforcing the 6-attachment count cap and
 *   10 MiB size cap.
 *
 * Real Tauri IPC round-trips and mounted desktop destination routing belong to
 * `tests/e2e/tauri/chat/region-picker-draft.spec.ts` (`--project=tauri`).
 */

import type { DesktopElementReference } from "@cognia/plugin-contract/types/artifact/index"
import { expect, test } from "@/tests/e2e/fixtures/test"
import { ensureAppMounted, setCogniaSettings, waitForTestGlobals } from "../helpers/db-reset"

const ONBOARDED = {
  onboardingProgress: {
    version: 2,
    path: "completed",
    completedAt: "2026-01-01T00:00:00.000Z",
  },
}

const SAMPLE_CONTROL: DesktopElementReference = {
  platform: "macos",
  app: { pid: 1001, name: "Notes", bundleId: "com.apple.Notes", processName: "Notes" },
  window: { title: "Scratchpad" },
  isWindow: false,
  role: "AXButton",
  identifier: "share-btn",
  name: "Share",
  bounds: { x: 40, y: 80, width: 64, height: 28 },
  locator: "ael1:e2e-notes-share",
  fingerprint: "fp-e2e-notes-share",
  capturedAt: 1_764_300_000_000,
}

async function bootWebChat(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/")
  await ensureAppMounted(page)
  await setCogniaSettings(page, ONBOARDED)
  await page.goto("about:blank")
  await page.goto("/", { waitUntil: "domcontentloaded" })
  await waitForTestGlobals(page, 30_000, true)
  await expect(page.getByTestId("composer-attach-menu")).toBeVisible({ timeout: 20_000 })
}

test.describe("web — region picker boundary (A1) and draft staging (A6)", () => {
  test("A1: web shell hides the region picker in the attach menu and Desktop settings", async ({
    page,
  }) => {
    await bootWebChat(page)

    const capabilities = await page.evaluate(() => window.__cogniaE2ERegionPicker!.capabilities())
    expect(capabilities.supported).toBe(false)
    expect(capabilities.platformSupported).toBe(false)

    await page.getByTestId("composer-attach-menu").click()
    await expect(page.getByRole("button", { name: "Upload files", exact: true })).toBeVisible()
    await expect(page.getByRole("button", { name: /capture screen region/i })).toHaveCount(0)

    await page.goto("/settings?section=desktop", { waitUntil: "domcontentloaded" })
    await expect(page.getByRole("heading", { name: "Settings Desktop" })).toBeVisible()
    await expect(page.getByText("Desktop app only", { exact: true })).toBeVisible()
    await expect(page.locator('[data-setting-id="region-picker"]')).toHaveCount(0)
  })

  test("A6: capture delivered off the chat route hydrates into only the target conversation", async ({
    page,
  }) => {
    await bootWebChat(page)
    const sessionA = await page.evaluate(async () => {
      const seeded = await window.__cogniaSeedStagedConversation!({
        title: "Web Region Target A",
        stages: [
          {
            kind: "append",
            message: { id: "wa-u1", role: "user", parts: [{ type: "text", text: "Draft A" }] },
          },
        ],
      })
      return seeded.sessionId
    })
    const sessionB = await page.evaluate(async () => {
      const seeded = await window.__cogniaSeedStagedConversation!({
        title: "Web Region Unrelated B",
        stages: [
          {
            kind: "append",
            message: { id: "wb-u1", role: "user", parts: [{ type: "text", text: "Draft B" }] },
          },
        ],
      })
      return seeded.sessionId
    })

    await page.evaluate((id) => window.__cogniaE2ERegionPicker!.setActiveSession(id), sessionA)
    await expect(
      page.getByRole("main").getByText("Web Region Target A", { exact: true })
    ).toBeVisible()
    // Inside the app: a page load would drop the queued capture and start over
    // on the welcome page.
    await page.getByRole("button", { name: "Open settings", exact: true }).click()
    await expect(page.getByTestId("settings-back")).toBeVisible({ timeout: 15_000 })

    const queued = await page.evaluate(
      (element) => window.__cogniaE2ERegionPicker!.deliver({ element }),
      SAMPLE_CONTROL
    )
    expect(queued.outcome).toEqual({ kind: "queued", sessionId: sessionA })
    expect(queued.navigatedToChat).toBe(true)

    await page.getByTestId("settings-back").click()
    await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(1, { timeout: 15_000 })
    await expect(page.getByTestId("artifact-selection-chip")).toHaveCount(1)
    await expect(page.getByTestId("artifact-selection-chip")).toContainText("Share")

    // Switching to another session confirms the staged draft stayed isolated to session A.
    await page.evaluate((id) => window.__cogniaE2ERegionPicker!.setActiveSession(id), sessionB)
    await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(0)
    await expect(page.getByTestId("artifact-selection-chip")).toHaveCount(0)
  })

  test("A6: composer attachment gate enforces the 6-file cap and 10 MiB size cap", async ({
    page,
  }) => {
    await bootWebChat(page)
    const sessionId = await page.evaluate(async () => {
      const seeded = await window.__cogniaSeedStagedConversation!({
        title: "Web Region Limits",
        stages: [
          {
            kind: "append",
            message: { id: "wl-u1", role: "user", parts: [{ type: "text", text: "Limits" }] },
          },
        ],
      })
      return seeded.sessionId
    })
    await page.evaluate((id) => window.__cogniaE2ERegionPicker!.setActiveSession(id), sessionId)
    await expect(
      page.getByRole("main").getByText("Web Region Limits", { exact: true })
    ).toBeVisible()
    await expect(page.getByTestId("welcome-composer")).toBeHidden()

    // Only Tauri registers a capture destination. Web queues first, then the
    // mounted composer consumes each item through its normal intake gate.
    const oversized = await page.evaluate(() =>
      window.__cogniaE2ERegionPicker!.deliver({ oversizedBytes: 11 * 1024 * 1024 })
    )
    expect(oversized.outcome).toEqual({ kind: "queued", sessionId })
    await expect(page.getByText("1 file exceeded 10MB.", { exact: true })).toBeVisible()
    await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(0)

    // Queue six valid captures one by one; all six stage into the draft.
    for (let i = 0; i < 6; i += 1) {
      const capture = await page.evaluate(
        (index) => window.__cogniaE2ERegionPicker!.deliver({ resultId: `web-cap-${index}` }),
        i
      )
      expect(capture.outcome).toEqual({ kind: "queued", sessionId })
      await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(i + 1, {
        timeout: 10_000,
      })
    }

    // A seventh capture is refused by MAX_FILES = 6 without increasing chip count.
    const seventh = await page.evaluate(() =>
      window.__cogniaE2ERegionPicker!.deliver({ resultId: "web-cap-overflow" })
    )
    expect(seventh.outcome).toEqual({ kind: "queued", sessionId })
    await expect(page.getByText("Only 6 attachments allowed.")).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(6)
  })
})
