/**
 * Tauri E2E: desktop region picker (plan §7 A6 & §6 rollout switches).
 *
 * Covers what Jest cannot prove alone:
 * - Real Rust IPC round-trip for `region_picker_capabilities` and
 *   `region_picker_set_preferences`, persisted on disk and reflected live in
 *   Settings → Desktop and the Composer `+` attach menu.
 * - Real A6 draft delivery through the mounted desktop Composer (`acceptFiles`,
 *   `registerComposerDestination`, `useComposerIntentStore`, `useChatStore`):
 *   focused composer, unfocused active composer, no-composer route staging,
 *   per-session draft isolation, 6-attachment count limit, >10 MiB size limit,
 *   and `desktopElement` control-reference chip staging.
 *
 * Runs under the Windows-only `tauri` Playwright project (`PLAYWRIGHT_TAURI=1`).
 */

import type { DesktopElementReference } from "@cognia/plugin-contract/types/artifact/index"
import { gotoTauri } from "../../helpers/tauri-page"
import { expect, test } from "../fixtures"
import { resetCogniaDb, waitForTestGlobals } from "../../helpers/db-reset"

const SAMPLE_CONTROL: DesktopElementReference = {
  platform: "windows",
  app: { pid: 4242, name: "Mail", processName: "mail.exe" },
  window: { title: "Compose", className: "MailWindow" },
  isWindow: false,
  role: "Button",
  identifier: "send-btn",
  name: "Send",
  bounds: { x: 120, y: 240, width: 88, height: 32 },
  locator: "uia1:e2e-send-button",
  fingerprint: "fp-e2e-send",
  capturedAt: 1_764_300_000_000,
}

async function bootChat(page: import("@playwright/test").Page): Promise<void> {
  await resetCogniaDb(page)
  await gotoTauri(page, "/")
  await waitForTestGlobals(page, 30_000, true)
  await expect(page.getByRole("textbox", { name: /message/i }).first()).toBeVisible({
    timeout: 30_000,
  })
}

test.describe("tauri: region picker switches and A6 draft delivery", () => {
  test("real IPC preferences toggle the Settings card and the composer attach menu", async ({
    page,
  }) => {
    await bootChat(page)
    const initial = await page.evaluate(() => window.__cogniaE2ERegionPicker!.capabilities())
    expect(initial.platformSupported).toBe(true)
    expect(initial.rollout.defaults.enabled).toBe(true)

    try {
      await page.evaluate(() => window.__cogniaE2ERegionPicker!.setPreferences({}))
      await gotoTauri(page, "/settings?section=desktop")
      await page.waitForFunction(() => Boolean(window.__cogniaE2ERegionPicker))

      const card = page.locator('[data-setting-id="region-picker"]')
      await expect(card).toBeVisible({ timeout: 15_000 })
      const enabledSwitch = page.locator("#region-picker-enabled")
      await expect(enabledSwitch).toBeChecked()

      // Turning the master switch off hides the composer attach menu entry.
      await enabledSwitch.click()
      await expect(enabledSwitch).not.toBeChecked()
      const afterOff = await page.evaluate(() => window.__cogniaE2ERegionPicker!.capabilities())
      expect(afterOff.supported).toBe(false)

      await page.getByTestId("settings-back").click()
      await expect(page.getByTestId("composer-attach-menu")).toBeVisible({ timeout: 15_000 })
      await page.getByTestId("composer-attach-menu").click()
      await expect(page.getByRole("button", { name: "Upload files", exact: true })).toBeVisible()
      await expect(page.getByRole("button", { name: /capture screen region/i })).toHaveCount(0)

      // Restoring defaults turns the entry back on live via `region-picker://capabilities`.
      const restored = await page.evaluate(() => window.__cogniaE2ERegionPicker!.setPreferences({}))
      expect(restored.supported).toBe(true)
      await expect(page.getByRole("button", { name: /capture screen region/i })).toBeVisible({
        timeout: 10_000,
      })
    } finally {
      await page.evaluate(
        (preferences) => window.__cogniaE2ERegionPicker!.setPreferences(preferences),
        initial.rollout.preferences
      )
    }
  })

  test("A6: focused and unfocused composers stage one image + control chip into only the target session", async ({
    page,
  }) => {
    await bootChat(page)
    const sessionA = await page.evaluate(async () => {
      const seeded = await window.__cogniaSeedStagedConversation!({
        title: "Region Target A",
        stages: [
          {
            kind: "append",
            message: { id: "a-u1", role: "user", parts: [{ type: "text", text: "Session A" }] },
          },
        ],
      })
      return seeded.sessionId
    })
    const sessionB = await page.evaluate(async () => {
      const seeded = await window.__cogniaSeedStagedConversation!({
        title: "Region Unrelated B",
        stages: [
          {
            kind: "append",
            message: { id: "b-u1", role: "user", parts: [{ type: "text", text: "Session B" }] },
          },
        ],
      })
      return seeded.sessionId
    })

    await page.evaluate((id) => window.__cogniaE2ERegionPicker!.setActiveSession(id), sessionA)
    await expect(page.getByRole("main").getByText("Region Target A", { exact: true })).toBeVisible()
    await expect(page.getByTestId("welcome-composer")).toBeHidden()
    const composer = page.getByRole("textbox", { name: "Message", exact: true })
    await composer.click()

    // 1. Focused composer receives the image and the desktopElement reference chip.
    const focusedDelivery = await page.evaluate(
      (element) => window.__cogniaE2ERegionPicker!.deliver({ element }),
      SAMPLE_CONTROL
    )
    expect(focusedDelivery.outcome).toEqual({ kind: "staged", sessionId: sessionA })
    await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(1)
    await expect(page.getByTestId("artifact-selection-chip")).toHaveCount(1)
    await expect(page.getByTestId("artifact-selection-chip")).toContainText("Send")

    // 2. Unfocused composer (e.g. global shortcut over another app) still targets session A.
    await composer.evaluate((el) => (el as HTMLElement).blur())
    const unfocusedDelivery = await page.evaluate(() => window.__cogniaE2ERegionPicker!.deliver({}))
    expect(unfocusedDelivery.outcome).toEqual({ kind: "staged", sessionId: sessionA })
    await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(2)

    // 3. Switching to session B proves nothing leaked into the other conversation.
    await page.evaluate((id) => window.__cogniaE2ERegionPicker!.setActiveSession(id), sessionB)
    await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(0)
    await expect(page.getByTestId("artifact-selection-chip")).toHaveCount(0)
  })

  test("A6: no mounted composer queues the capture and hydrates the draft when returning to chat", async ({
    page,
  }) => {
    await bootChat(page)
    await gotoTauri(page, "/settings?section=desktop")
    await page.waitForFunction(() => Boolean(window.__cogniaE2ERegionPicker))

    const queued = await page.evaluate(
      (element) => window.__cogniaE2ERegionPicker!.deliver({ element }),
      SAMPLE_CONTROL
    )
    expect(queued.outcome.kind).toBe("queued")
    expect(queued.navigatedToChat).toBe(true)

    await page.getByTestId("settings-back").click()
    await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(1, { timeout: 15_000 })
    await expect(page.getByTestId("artifact-selection-chip")).toHaveCount(1)
    await expect(page.getByTestId("artifact-selection-chip")).toContainText("Send")
  })

  test("A6: enforces the 6-attachment count cap and 10 MiB size cap with refusal outcomes", async ({
    page,
  }) => {
    await bootChat(page)
    const composer = page.getByRole("textbox", { name: /message/i }).first()
    await composer.click()

    // Oversized (> 10 MiB) capture is refused without adding any chip.
    const oversized = await page.evaluate(() =>
      window.__cogniaE2ERegionPicker!.deliver({ oversizedBytes: 11 * 1024 * 1024 })
    )
    expect(oversized.outcome.kind).toBe("refused")
    await expect(page.getByText("1 file exceeded 10MB.", { exact: true })).toBeVisible()
    await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(0)

    // Six captures succeed; the seventh is refused and the draft stays capped at 6.
    for (let i = 0; i < 6; i += 1) {
      const staged = await page.evaluate(
        (index) => window.__cogniaE2ERegionPicker!.deliver({ resultId: `e2e-cap-${index}` }),
        i
      )
      expect(staged.outcome.kind).toBe("staged")
    }
    await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(6)

    const seventh = await page.evaluate(() =>
      window.__cogniaE2ERegionPicker!.deliver({ resultId: "e2e-cap-overflow" })
    )
    expect(seventh.outcome.kind).toBe("refused")
    await expect(page.getByText("Only 6 attachments allowed.", { exact: true })).toBeVisible()
    await expect(page.getByTestId("composer-attachment-chip")).toHaveCount(6)
  })
})
