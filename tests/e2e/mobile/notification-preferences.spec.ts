/**
 * Mobile E2E: notification preference persistence and desktop-sync intent.
 *
 * ADR-0056 keeps OS permission device-local, while portable notification
 * preferences persist on the phone and enqueue `app_settings_update` for a
 * paired desktop. Match the saved edit to the command the Host received.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"

import { bootstrapCogniaMobile, readDexieRow, readDexieRows } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"
import {
  companionConfigSecureStorage,
  hostCalls,
  mockV2BaseUrl,
  provisionMockCompanionConfig,
  waitForPairedHost,
} from "./companion-fixture"

interface SettingsRow {
  notificationPreferences?: {
    globalDefaultChannels: string[]
    quietHours: { enabled: boolean; start: string; end: string }
    perSource: Record<string, { enabled: boolean } | undefined>
  }
}

interface QueueRow {
  command: string
  idempotencyKey: string
  status: string
  payload: {
    patch?: {
      notificationPreferences?: SettingsRow["notificationPreferences"]
    }
  }
}

test.describe("mobile — Notification preferences", () => {
  test("persists portable preferences and delivers them to the paired desktop", async ({
    page,
  }) => {
    const companionConfig = await provisionMockCompanionConfig(mockV2BaseUrl())
    await injectCapacitor(page, {
      secureStorage: companionConfigSecureStorage(companionConfig),
    })
    await page.goto("/onboarding")
    await bootstrapCogniaMobile(page, "paired", {}, "/me/notifications")
    await waitForPairedHost(page)
    await expect(page.getByTestId("mobile-notifications-page")).toBeVisible()

    const osChannel = page.getByTestId("notification-channel-os")
    await expect(osChannel).not.toBeChecked()
    await osChannel.click()
    await expect
      .poll(async () => {
        const row = await readDexieRow<SettingsRow>(page, {
          table: "settings",
          key: "singleton",
        })
        return row?.notificationPreferences?.globalDefaultChannels
      })
      .toContain("os")

    const quietHours = page.getByTestId("notification-quiet-hours")
    await expect(quietHours).not.toBeChecked()
    await quietHours.click()
    await expect(page.getByTestId("notification-quiet-hours-start")).toBeVisible()
    await page.getByTestId("notification-quiet-hours-start").fill("21:30")
    // The time is saved once the field is left, not on every digit.
    await page.getByTestId("notification-quiet-hours-start").blur()
    await expect
      .poll(async () => {
        const row = await readDexieRow<SettingsRow>(page, {
          table: "settings",
          key: "singleton",
        })
        return row?.notificationPreferences?.quietHours
      })
      .toMatchObject({ enabled: true, start: "21:30", end: "08:00" })

    const connectorSource = page.getByTestId("notification-source-connector")
    await expect(connectorSource).toBeChecked()
    await connectorSource.click()
    await expect
      .poll(async () => {
        const row = await readDexieRow<SettingsRow>(page, {
          table: "settings",
          key: "singleton",
        })
        return row?.notificationPreferences?.perSource.connector?.enabled
      })
      .toBe(false)

    const connectorEdit = async () => {
      const queued = await readDexieRows<QueueRow>(page, { table: "mobileOutboundQueue" })
      return queued.find(
        (row) =>
          row.command === "app_settings_update" &&
          row.payload.patch?.notificationPreferences?.perSource.connector?.enabled === false
      )
    }
    await expect.poll(async () => (await connectorEdit())?.status).toBe("sent")
    const edit = (await connectorEdit())!
    expect(edit.payload.patch?.notificationPreferences).toMatchObject({
      globalDefaultChannels: expect.arrayContaining(["os"]),
      quietHours: { enabled: true, start: "21:30", end: "08:00" },
      perSource: { connector: { enabled: false } },
    })
    expect(
      (await hostCalls()).filter((call) => call.idempotencyKey === edit.idempotencyKey)
    ).toEqual([
      {
        command: "app_settings_update",
        idempotencyKey: edit.idempotencyKey,
        body: expect.objectContaining(edit.payload),
      },
    ])

    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("notification-channel-os")).toBeChecked()
    await expect(page.getByTestId("notification-quiet-hours")).toBeChecked()
    await expect(page.getByTestId("notification-quiet-hours-start")).toHaveValue("21:30")
    await expect(page.getByTestId("notification-source-connector")).not.toBeChecked()
  })
})
