import { expect, test } from "@/tests/e2e/fixtures/test"
import type { NotificationRecord } from "@/types/notifications"
import { bootstrapStandaloneMobile, readDexieRows } from "../helpers/db-reset"
import type { PushNotification } from "../helpers/inject-capacitor"

interface PushControl {
  hasPushListeners(): boolean
  pushPushNotification(notification: PushNotification): void
  pushPushNotificationAction(action: { actionId: string; notification: PushNotification }): void
}

test("@critical foreground push reaches the phone's center once and only a tap opens its target", async ({
  page,
}) => {
  await bootstrapStandaloneMobile(page, undefined, "/me/notifications")
  const feed = page.getByTestId("notification-feed-mobile")
  await expect(feed).toBeVisible()
  await page.waitForFunction(() =>
    (window as unknown as { __cogniaCapMock: PushControl }).__cogniaCapMock.hasPushListeners()
  )

  const notification = {
    id: "mobile-e2e-native-push",
    title: "Backup requested",
    body: "Open your backup controls.",
    data: { notificationId: "mobile-e2e-backup", href: "/me/backup" },
  }
  await page.evaluate((message) => {
    const mock = (window as unknown as { __cogniaCapMock: PushControl }).__cogniaCapMock
    mock.pushPushNotification(message)
    mock.pushPushNotification(message)
  }, notification)

  await expect(feed.getByText(notification.title, { exact: true })).toBeVisible()
  await expect(feed.getByText(notification.body, { exact: true })).toBeVisible()
  await expect(page).toHaveURL(/\/me\/notifications\/?$/)
  const records = async () =>
    (await readDexieRows<NotificationRecord>(page, { table: "notifications" }))
      .filter((record) => record.groupKey === notification.data.notificationId)
      .map(({ title, href, count }) => ({ title, href, count }))
  await expect
    .poll(records)
    .toEqual([{ title: notification.title, href: notification.data.href, count: 1 }])

  await page.evaluate((message) => {
    const mock = (window as unknown as { __cogniaCapMock: PushControl }).__cogniaCapMock
    mock.pushPushNotificationAction({ actionId: "tap", notification: message })
  }, notification)
  await expect(page).toHaveURL(/\/me\/backup\/?$/)
  await expect(page.getByTestId("backup-export")).toBeVisible()
  await expect
    .poll(records)
    .toEqual([{ title: notification.title, href: notification.data.href, count: 1 }])
})
