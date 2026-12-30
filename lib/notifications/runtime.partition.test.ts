/** @jest-environment jsdom */
// F14: a notification that started under one account must not land in the
// next one. Real Dexie (fake-indexeddb) and the real partition switch.

let mockReleaseSinkCheck: (() => void) | null = null
let mockSinkCheckStarted: (() => void) | null = null
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  checkPersonalSink: jest.fn(
    () =>
      new Promise((resolve) => {
        mockReleaseSinkCheck = () => resolve({ outcome: "allow" })
        mockSinkCheckStarted?.()
      })
  ),
}))
jest.mock("sonner", () => ({
  toast: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), success: jest.fn() },
}))
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: jest.fn(async () => ({ sent: 1 })) },
}))
jest.mock("@/lib/tauri/notification", () => ({
  checkNotificationPermission: jest.fn(),
  notify: jest.fn(),
}))
jest.mock("@/lib/chat/conversation-channel", () => ({
  conversationChannelFor: jest.fn(),
}))
const mockPlatform = jest.fn(() => "web")
jest.mock("@/lib/platform/detect", () => ({
  detectPlatform: () => mockPlatform(),
  isTauri: () => false,
  isCapacitor: () => false,
  isHeadlessHost: () => false,
}))

import { toast } from "sonner"
import { checkNotificationPermission, notify as osNotify } from "@/lib/tauri/notification"
import { conversationChannelFor } from "@/lib/chat/conversation-channel"
import type { ConversationChannel } from "@/types/modules/ports/conversation-channel"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import * as personalSinkHost from "@/lib/execution/personal-sink"
import {
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
  DatabaseScopeChangedError,
  getDb,
} from "@/lib/db/schema"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { useNotificationStore } from "@/stores/notifications/notification-store"
import { notify, refreshOsPermission } from "./runtime"

const fixture = createRecreatedDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  jest.clearAllMocks()
  mockPlatform.mockReturnValue("web")
  refreshOsPermission()
  mockReleaseSinkCheck = null
  useNotificationStore.setState({ items: [], directedUnread: 0, ambientUnseen: 0 })
})
afterAll(fixture.dispose)

it("refuses to write a notification into the partition that became active mid-flight", async () => {
  const originalDb = getDb()
  const started = new Promise<void>((resolve) => {
    mockSinkCheckStarted = resolve
  })
  const pending = notify(
    {
      source: "system",
      level: "warning",
      title: "STARTED_UNDER_A",
      channels: ["center", "toast"],
    },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  await started

  activateAccountDatabase("acct-notify-b", "target-b")
  activateAccountContentCipher(
    await AccountContentCipher.createForTesting("acct-notify-b", activeDatabaseName())
  )
  const accountDb = getDb()
  expect(accountDb).not.toBe(originalDb)
  try {
    mockReleaseSinkCheck?.()
    await expect(pending).rejects.toBeInstanceOf(DatabaseScopeChangedError)

    expect(await accountDb.notifications.count()).toBe(0)
    expect(toast.warning).not.toHaveBeenCalled()
    expect(useNotificationStore.getState().items).toEqual([])
  } finally {
    lockAccountContentCipher()
    await accountDb.delete()
    clearAccountDatabaseSelection()
  }
  // Nor did it land late in the partition it started in.
  const titles = (await getDb().notifications.toArray()).map((row) => row.title)
  expect(titles).not.toContain("STARTED_UNDER_A")
})

it.each(["os", "im"] as const)(
  "T005 cancels %s delivery after switching away and back before submission",
  async (channel) => {
    mockSinkCheckStarted = () => mockReleaseSinkCheck?.()
    const before = activeDatabaseName()
    const switchBack = jest.fn(() => {
      activateAccountDatabase("acct-notify-b", "target-b")
      clearAccountDatabaseSelection()
    })
    const deliverNotification = jest.fn()
    if (channel === "os") {
      mockPlatform.mockReturnValue("tauri")
      jest.mocked(checkNotificationPermission).mockImplementationOnce(async () => {
        switchBack()
        return "granted" as const
      })
    } else {
      jest.mocked(conversationChannelFor).mockImplementationOnce(async () => {
        switchBack()
        return { deliverNotification } as unknown as ConversationChannel
      })
    }
    await expect(
      notify(
        {
          source: "scheduler",
          sourceRef: { kind: "conversation", id: "telegram:tg-1:9" },
          level: "error",
          title: "STORED_UNDER_A",
          channels: ["center", channel],
        },
        { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
      )
    ).rejects.toBeInstanceOf(DatabaseScopeChangedError)
    expect(switchBack).toHaveBeenCalledTimes(1)
    expect(activeDatabaseName()).toBe(before)
    expect(osNotify).not.toHaveBeenCalled()
    expect(deliverNotification).not.toHaveBeenCalled()
    expect(useNotificationStore.getState().items).toEqual([])
    const rows = await getDb().notifications.toArray()
    expect(rows).toEqual([
      expect.objectContaining({ title: "STORED_UNDER_A", deliveredVia: ["center"] }),
    ])
  }
)

it("still persists, toasts and badges when the partition stays put", async () => {
  mockSinkCheckStarted = () => mockReleaseSinkCheck?.()
  const id = await notify(
    { source: "system", level: "warning", title: "SAME_PARTITION", channels: ["center", "toast"] },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect((await getDb().notifications.get(id))?.title).toBe("SAME_PARTITION")
  expect(toast.warning).toHaveBeenCalledTimes(1)
  expect(useNotificationStore.getState().items.map((row) => row.id)).toEqual([id])
})
