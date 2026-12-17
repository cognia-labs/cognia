/** @jest-environment jsdom */
import * as personalSinkHost from "@/lib/execution/personal-sink"
import type { NotificationRecord, NotificationPreferences } from "@/types/notifications"
import { DEFAULT_NOTIFICATION_PREFERENCES } from "@/types/notifications"
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  checkPersonalSink: jest.fn(async () => ({ outcome: "allow" })),
}))

// `mock`-prefixed names are exempt from jest's factory hoisting guard.
const mockRows = new Map<string, NotificationRecord>()
let mockStoredPrefs: Partial<NotificationPreferences> | undefined
const mockPlatform = jest.fn<"tauri" | "mobile" | "web" | "headless", []>(() => "tauri")
let mockPermissionGrantedHandler: (() => void) | null = null
const mockTransportCall = jest.fn()
const mockLocalTransportCall = jest.fn()
let mockIsTauri = false

jest.mock("sonner", () => ({
  toast: { info: jest.fn(), success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
jest.mock("@/lib/tauri/notification", () => ({
  checkNotificationPermission: jest.fn(),
  ensureNotificationPermission: jest.fn(),
  notify: jest.fn(),
}))
jest.mock("@/lib/platform/detect", () => ({
  detectPlatform: () => mockPlatform(),
  isTauri: () => mockIsTauri,
  isCapacitor: () => false,
  isHeadlessHost: () => false,
}))
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => mockTransportCall(...args) },
  localTransport: { call: (...args: unknown[]) => mockLocalTransportCall(...args) },
}))
jest.mock("@/lib/capacitor/local-notifications", () => ({
  DEFAULT_CHANNEL_ID: "cognia-default",
  SILENT_CHANNEL_ID: "cognia-silent",
  checkPermission: jest.fn(),
  schedule: jest.fn(),
  subscribeNotificationPermissionGranted: jest.fn((handler: () => void) => {
    mockPermissionGrantedHandler = handler
    return jest.fn()
  }),
}))
let mockResumeHandler: (() => void) | null = null
jest.mock("@/lib/capacitor/app", () => ({
  subscribeResume: jest.fn(async (handler: () => void) => {
    mockResumeHandler = handler
    return () => {}
  }),
}))
jest.mock("@/stores/settings", () => ({
  useSettingsStore: {
    getState: () => ({ settings: { notificationPreferences: mockStoredPrefs } }),
  },
}))
jest.mock("@/lib/db/notifications", () => {
  const store = {
    scope: {
      databaseName: "cognia-test",
      databaseEpoch: 0,
      isActive: () => true,
      assertActive: () => {},
    },
    assertCurrent: jest.fn(() => {}),
    findByDedupeKey: jest.fn(async (key: string, since: number) =>
      [...mockRows.values()].find(
        (r) => r.dedupeKey === key && r.updatedAt >= since && r.readState !== "done"
      )
    ),
    findByOperationKey: jest.fn(async (opKey: string) =>
      [...mockRows.values()].find((r) => r.correlationId === opKey)
    ),
    listByGroupKey: jest.fn(async (groupKey: string) =>
      [...mockRows.values()].filter((r) => r.groupKey === groupKey)
    ),
    putNotification: jest.fn(async (r: NotificationRecord) => {
      mockRows.set(r.id, r)
    }),
    patchNotification: jest.fn(async (id: string, patch: Partial<NotificationRecord>) => {
      const cur = mockRows.get(id)
      if (cur) mockRows.set(id, { ...cur, ...patch })
    }),
    pruneNotifications: jest.fn(async (): Promise<string[]> => []),
  }
  return { ...store, captureNotificationStore: () => store }
})

import { toast } from "sonner"
import * as tauriMod from "@/lib/tauri/notification"
import * as localNotifications from "@/lib/capacitor/local-notifications"
import { notify, refreshOsPermission } from "./runtime"
import { __resetNotificationSoundForTesting } from "./sound"
import { useNotificationStore } from "@/stores/notifications/notification-store"

const toastFns = toast as unknown as Record<"info" | "success" | "warning" | "error", jest.Mock>
const tauri = tauriMod as jest.Mocked<typeof tauriMod>
const local = localNotifications as jest.Mocked<typeof localNotifications>
const rows = mockRows

beforeEach(() => {
  jest.clearAllMocks()
  rows.clear()
  refreshOsPermission()
  mockPlatform.mockReturnValue("tauri")
  tauri.checkNotificationPermission.mockResolvedValue("granted")
  tauri.ensureNotificationPermission.mockResolvedValue("granted")
  local.checkPermission.mockResolvedValue({ kind: "ok", value: "granted" })
  local.schedule.mockResolvedValue({ kind: "ok", value: [1] })
  mockTransportCall.mockResolvedValue({ sent: 1 })
  mockStoredPrefs = { globalDefaultChannels: ["center", "toast", "os"] }
  useNotificationStore.setState({ items: [], directedUnread: 0, ambientUnseen: 0 })
})

it("persists, ingests into the store, and fires a toast", async () => {
  const id = await notify(
    { source: "system", level: "warning", title: "Hello", body: "World" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect(rows.get(id)).toBeDefined()
  expect(toastFns.warning).toHaveBeenCalledWith(
    "Hello",
    expect.objectContaining({ description: "World" })
  )
  expect(useNotificationStore.getState().items.map((r) => r.id)).toEqual([id])
})

it("keeps the Host notification execution separate from public input", async () => {
  const id = await notify(
    { source: "scheduler", level: "info", title: "Result" },
    {
      personalContext: { executionRunId: "host-notification-run" },
    }
  )
  expect(rows.get(id)?.personalContext).toEqual(
    expect.objectContaining({
      executionRunId: "host-notification-run",
      receiptAttemptId: expect.any(String),
    })
  )
})

it("maps level to the matching sonner method", async () => {
  await notify(
    { source: "system", level: "success", title: "ok" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect(toastFns.success).toHaveBeenCalled()
  await notify(
    { source: "system", level: "critical", title: "crit" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect(toastFns.error).toHaveBeenCalled() // critical → error styling
})

it("fires the OS notification when permission is granted", async () => {
  await notify(
    { source: "system", level: "warning", title: "T", body: "B", directed: true },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect(tauri.notify).toHaveBeenCalledWith({ title: "T", body: "B" })
})

it("suppresses OS when permission is denied", async () => {
  tauri.checkNotificationPermission.mockResolvedValue("denied")
  refreshOsPermission()
  await notify(
    { source: "system", level: "warning", title: "T" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect(tauri.notify).not.toHaveBeenCalled()
})

it("caches the permission check across notifications until refreshed", async () => {
  await notify(
    { source: "system", level: "warning", title: "1" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  await notify(
    { source: "system", level: "warning", title: "2" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect(tauri.checkNotificationPermission).toHaveBeenCalledTimes(1)
  refreshOsPermission()
  await notify(
    { source: "system", level: "warning", title: "3" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect(tauri.checkNotificationPermission).toHaveBeenCalledTimes(2)
})

it("uses Capacitor local notifications for the OS channel on mobile", async () => {
  mockPlatform.mockReturnValue("mobile")
  refreshOsPermission()

  await notify(
    {
      source: "system",
      level: "warning",
      title: "Mobile",
      body: "Native",
      href: "/inbox",
    },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )

  expect(local.checkPermission).toHaveBeenCalledTimes(1)
  expect(local.schedule).toHaveBeenCalledWith([
    expect.objectContaining({ title: "Mobile", body: "Native", extra: { route: "/inbox" } }),
  ])
  expect(tauri.notify).not.toHaveBeenCalled()
})

it("does not prompt or schedule a mobile OS notification without an existing grant", async () => {
  mockPlatform.mockReturnValue("mobile")
  local.checkPermission.mockResolvedValue({ kind: "ok", value: "prompt" })
  refreshOsPermission()

  await notify(
    { source: "system", level: "warning", title: "Mobile" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )

  expect(local.checkPermission).toHaveBeenCalledTimes(1)
  expect(local.schedule).not.toHaveBeenCalled()
})

it("invalidates a cached mobile denial when another permission surface grants access", async () => {
  mockPlatform.mockReturnValue("mobile")
  local.checkPermission.mockResolvedValueOnce({ kind: "ok", value: "prompt" })
  refreshOsPermission()
  await notify(
    { source: "system", level: "warning", title: "Before grant" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect(mockPermissionGrantedHandler).not.toBeNull()

  local.checkPermission.mockResolvedValueOnce({ kind: "ok", value: "granted" })
  mockPermissionGrantedHandler?.()
  await notify(
    { source: "system", level: "warning", title: "After grant" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )

  expect(local.checkPermission).toHaveBeenCalledTimes(2)
  expect(local.schedule).toHaveBeenCalledTimes(1)
})

it("stops scheduling after the permission is revoked in system settings (F17)", async () => {
  mockPlatform.mockReturnValue("mobile")
  refreshOsPermission()
  const host = {
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
  }
  await notify({ source: "system", level: "warning", title: "While allowed" }, host)
  expect(local.schedule).toHaveBeenCalledTimes(1)
  expect(mockResumeHandler).not.toBeNull()

  // Revoked out of band, then the user comes back to the app.
  local.checkPermission.mockResolvedValue({ kind: "ok", value: "denied" })
  mockResumeHandler?.()
  await notify({ source: "system", level: "warning", title: "After revoke" }, host)

  expect(local.checkPermission).toHaveBeenCalledTimes(2)
  expect(local.schedule).toHaveBeenCalledTimes(1)
})

it("resumes scheduling after the permission is granted in system settings (F17)", async () => {
  mockPlatform.mockReturnValue("mobile")
  local.checkPermission.mockResolvedValue({ kind: "ok", value: "denied" })
  refreshOsPermission()
  const host = {
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
  }
  await notify({ source: "system", level: "warning", title: "While denied" }, host)
  expect(local.schedule).not.toHaveBeenCalled()

  local.checkPermission.mockResolvedValue({ kind: "ok", value: "granted" })
  mockResumeHandler?.()
  await notify({ source: "system", level: "warning", title: "After grant" }, host)

  expect(local.schedule).toHaveBeenCalledTimes(1)
})

it("re-reads a desktop permission when the window regains focus (F17)", async () => {
  tauri.checkNotificationPermission.mockResolvedValue("denied")
  refreshOsPermission()
  const host = {
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
  }
  await notify({ source: "system", level: "warning", title: "While denied" }, host)
  expect(tauri.notify).not.toHaveBeenCalled()

  tauri.checkNotificationPermission.mockResolvedValue("granted")
  window.dispatchEvent(new Event("focus"))
  await notify({ source: "system", level: "warning", title: "After grant" }, host)

  expect(tauri.notify).toHaveBeenCalledTimes(1)
})

it("refuses to persist, fan out or badge a notification whose partition changed (F14)", async () => {
  const { captureNotificationStore } = jest.requireMock("@/lib/db/notifications") as {
    captureNotificationStore: () => { assertCurrent: jest.Mock; putNotification: jest.Mock }
  }
  const store = captureNotificationStore()
  const switched = new Error("database scope changed")
  store.putNotification.mockRejectedValueOnce(switched)

  await expect(
    notify(
      { source: "system", level: "warning", title: "Started under A" },
      { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
    )
  ).rejects.toBe(switched)

  expect(rows.size).toBe(0)
  expect(toastFns.warning).not.toHaveBeenCalled()
  expect(tauri.notify).not.toHaveBeenCalled()
  expect(useNotificationStore.getState().items).toEqual([])
})

it("drops the channels and the badge when the partition changes after persisting (F14)", async () => {
  const { captureNotificationStore } = jest.requireMock("@/lib/db/notifications") as {
    captureNotificationStore: () => { assertCurrent: jest.Mock }
  }
  const store = captureNotificationStore()
  const switched = new Error("database scope changed")
  store.assertCurrent.mockImplementationOnce(() => {
    throw switched
  })

  await expect(
    notify(
      { source: "system", level: "warning", title: "Persisted under A" },
      { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
    )
  ).rejects.toBe(switched)

  expect(toastFns.warning).not.toHaveBeenCalled()
  expect(useNotificationStore.getState().items).toEqual([])
})

it("does not attempt an OS notification on the web", async () => {
  mockPlatform.mockReturnValue("web")
  refreshOsPermission()

  await notify(
    { source: "system", level: "warning", title: "Web" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )

  expect(tauri.checkNotificationPermission).not.toHaveBeenCalled()
  expect(local.checkPermission).not.toHaveBeenCalled()
  expect(tauri.notify).not.toHaveBeenCalled()
  expect(local.schedule).not.toHaveBeenCalled()
})

it("uses the existing companion dispatcher for the push channel on desktop", async () => {
  mockStoredPrefs = { globalDefaultChannels: ["center", "push"] }

  const id = await notify(
    {
      source: "scheduler",
      level: "warning",
      title: "Private task title",
      body: "Private task body",
      href: "/inbox",
    },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )

  // `callHostAdmin` passes its (absent) call options through.
  expect(mockTransportCall).toHaveBeenCalledWith(
    "companion_push_notification",
    { notificationId: id, source: "scheduler", level: "warning", href: "/inbox" },
    undefined
  )
  expect(JSON.stringify(mockTransportCall.mock.calls)).not.toContain("Private task")
  expect(rows.get(id)?.deliveredVia).toContain("push")
})

// A04 cross-group fix: the push reaches this desktop's own paired phones over
// its own IPC, not the routed transport that refuses host-admin commands while
// a remote Host is selected.
it("pushes to this desktop's own paired devices over its own IPC", async () => {
  mockIsTauri = true
  mockStoredPrefs = { globalDefaultChannels: ["center", "push"] }
  mockLocalTransportCall.mockResolvedValueOnce({ sent: 1 })
  try {
    const id = await notify(
      { source: "scheduler", level: "warning", title: "T", href: "/inbox" },
      { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
    )
    expect(mockLocalTransportCall).toHaveBeenCalledWith(
      "companion_push_notification",
      { notificationId: id, source: "scheduler", level: "warning", href: "/inbox" },
      undefined
    )
    expect(mockTransportCall.mock.calls.map(([name]) => name)).not.toContain(
      "companion_push_notification"
    )
    expect(rows.get(id)?.deliveredVia).toContain("push")
  } finally {
    mockIsTauri = false
  }
})

it("does not mark push delivered when no offline companion accepted it", async () => {
  mockStoredPrefs = { globalDefaultChannels: ["center", "push"] }
  mockTransportCall.mockResolvedValueOnce({ sent: 0 })

  const id = await notify(
    { source: "system", level: "warning", title: "T" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )

  expect(rows.get(id)?.deliveredVia).not.toContain("push")
})

it("collapses toast + push into one remote_notification_publish on the headless brain", async () => {
  mockPlatform.mockReturnValue("headless")
  mockStoredPrefs = { globalDefaultChannels: ["center", "toast", "os", "push"] }
  mockTransportCall.mockResolvedValue({ id: "n" })

  const id = await notify(
    {
      source: "scheduler",
      level: "critical",
      title: "Nightly report failed",
      body: "step 3 blew up",
      href: "/scheduler",
    },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )

  const publishes = mockTransportCall.mock.calls.filter(
    (c) => c[0] === "remote_notification_publish"
  )
  expect(publishes).toHaveLength(1)
  expect(publishes[0][1]).toEqual({
    id,
    title: "Nightly report failed",
    body: "step 3 blew up",
    level: "error",
    href: "/scheduler",
    source: "scheduler",
  })
  expect(mockTransportCall.mock.calls.map(([name]) => name)).not.toContain(
    "companion_push_notification"
  )
  // No webview toast, no OS notification on the brain; the toast channel is
  // reported as delivered because it became the remote broadcast.
  expect(toastFns.error).not.toHaveBeenCalled()
  expect(tauri.notify).not.toHaveBeenCalled()
  const delivered = rows.get(id)?.deliveredVia ?? []
  expect(delivered).toContain("toast")
  expect(delivered).toContain("push")
  expect(delivered).not.toContain("os")
})

it("headless publish falls back to the title as body and drops external hrefs", async () => {
  mockPlatform.mockReturnValue("headless")
  // `toast` is not level-gated (push is), so an info-level toast still reaches
  // the remote broadcast on the brain.
  mockStoredPrefs = { globalDefaultChannels: ["center", "toast"] }
  mockTransportCall.mockResolvedValue({ id: "n" })
  await notify(
    { source: "system", level: "info", title: "Only title", href: "https://x" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect(mockTransportCall).toHaveBeenLastCalledWith(
    "remote_notification_publish",
    expect.objectContaining({ body: "Only title", href: undefined, level: "info" })
  )
})

it("records a failed mobile native delivery without marking the OS channel delivered", async () => {
  mockPlatform.mockReturnValue("mobile")
  local.schedule.mockResolvedValue({ kind: "error", message: "native failure" })
  refreshOsPermission()

  const id = await notify(
    { source: "system", level: "warning", title: "Mobile" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )

  expect(local.schedule).toHaveBeenCalledWith([
    expect.objectContaining({ body: "", extra: undefined }),
  ])
  expect(rows.get(id)?.deliveredVia).not.toContain("os")
})

it("wires the first action into the toast button", async () => {
  await notify(
    {
      source: "system",
      level: "info",
      title: "T",
      actions: [{ id: "a", label: "Open", command: "open" }],
    },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  const opts = toastFns.info.mock.calls[0][1]
  expect(opts.action.label).toBe("Open")
  expect(typeof opts.action.onClick).toBe("function")
})

it("falls back to default preferences when none are stored", async () => {
  mockStoredPrefs = undefined
  await notify(
    { source: "system", level: "info", title: "T" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  // default channels = center+toast → toast fires, os does not
  expect(toastFns.info).toHaveBeenCalled()
  expect(DEFAULT_NOTIFICATION_PREFERENCES.globalDefaultChannels).toEqual(["center", "toast"])
})

it("broadcasts every coalesced recurring occurrence to paired companions on headless while keeping single-call toast+push collapsed (F19)", async () => {
  mockPlatform.mockReturnValue("headless")
  mockStoredPrefs = { globalDefaultChannels: ["center", "toast", "push"] }
  mockTransportCall.mockResolvedValue({ id: "n" })
  const common = {
    source: "scheduler" as const,
    level: "warning" as const,
    dedupeKey: "task:daily-report:complete",
    coalesceWindowMs: Infinity,
  }
  const host = {
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
  }

  const first = await notify({ ...common, title: "Daily report", body: "Monday result" }, host)
  const second = await notify({ ...common, title: "Daily report", body: "Tuesday result" }, host)

  expect(second).toBe(first)
  expect(rows.get(second)?.count).toBe(2)
  const publishes = mockTransportCall.mock.calls.filter(
    ([command]) => command === "remote_notification_publish"
  )
  expect(publishes).toHaveLength(2)
  expect(publishes.map(([, payload]) => payload.body)).toEqual(["Monday result", "Tuesday result"])
})

it("passes silent channel/sound flags when prefs.sound is false (F17)", async () => {
  mockStoredPrefs = { globalDefaultChannels: ["center", "os"], sound: false }
  await notify(
    { source: "system", level: "warning", title: "Quiet desktop", href: "/inbox" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect(tauri.notify).toHaveBeenCalledWith({
    title: "Quiet desktop",
    body: undefined,
    extra: { route: "/inbox" },
    sound: "",
  })

  mockPlatform.mockReturnValue("mobile")
  refreshOsPermission()
  await notify(
    { source: "system", level: "warning", title: "Quiet mobile" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect(local.schedule).toHaveBeenCalledWith([
    expect.objectContaining({
      title: "Quiet mobile",
      channelId: "cognia-silent",
      sound: "",
    }),
  ])
})

it("truncates multi-byte CJK titles and bodies by UTF-8 byte length on headless publish (N05)", async () => {
  mockPlatform.mockReturnValue("headless")
  mockStoredPrefs = { globalDefaultChannels: ["center", "toast"] }
  mockTransportCall.mockResolvedValue({ id: "n" })

  const cjkTitle = "系统任务执行失败告警通知".repeat(10) // 120 chars = 360 UTF-8 bytes
  const cjkBody = "详细日志内容记录与堆栈跟踪信息".repeat(60) // 900 chars = 2700 UTF-8 bytes
  await notify(
    { source: "scheduler", level: "error", title: cjkTitle, body: cjkBody },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )

  const payload = mockTransportCall.mock.calls.at(-1)?.[1] as { title: string; body: string }
  const enc = new TextEncoder()
  expect(enc.encode(payload.title).byteLength).toBeLessThanOrEqual(160)
  expect(enc.encode(payload.body).byteLength).toBeLessThanOrEqual(2_000)
  expect(payload.title.includes("\ufffd")).toBe(false)
  expect(payload.body.includes("\ufffd")).toBe(false)
})

it(" omits 'os' from deliveredVia when tauri.notify rejects (N06)", async () => {
  tauri.notify.mockRejectedValueOnce(new Error("native IPC down"))
  const id = await notify(
    { source: "system", level: "warning", title: "Desktop fail" },
    { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
  )
  expect(rows.get(id)?.deliveredVia).toEqual(["center", "toast"])
})

it("silences ambient warnings under default directed soundMode and sounds on directed/all", async () => {
  const host = {
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
  }
  mockStoredPrefs = { globalDefaultChannels: ["center", "os"], soundMode: "directed" }

  await notify({ source: "system", level: "warning", title: "Ambient warn" }, host)
  expect(tauri.notify).toHaveBeenLastCalledWith({
    title: "Ambient warn",
    body: undefined,
    sound: "",
  })

  await notify({ source: "session", level: "warning", title: "Approval", directed: true }, host)
  expect(tauri.notify).toHaveBeenLastCalledWith({
    title: "Approval",
    body: undefined,
  })

  mockStoredPrefs = { globalDefaultChannels: ["center", "os"], soundMode: "all" }
  await notify({ source: "system", level: "warning", title: "All warn" }, host)
  expect(tauri.notify).toHaveBeenLastCalledWith({
    title: "All warn",
    body: undefined,
  })
})

it("plays the in-app toast chime only when soundMode permits (directed vs ambient vs off)", async () => {
  __resetNotificationSoundForTesting()
  let oscCount = 0
  class FakeAudioContext {
    state = "running"
    currentTime = 1
    destination = {}
    createOscillator() {
      oscCount++
      return {
        type: "sine",
        frequency: { value: 0, setValueAtTime: () => {} },
        connect: () => ({}),
        disconnect: () => {},
        onended: null,
        start: () => {},
        stop: () => {},
      }
    }
    createGain() {
      return {
        gain: { value: 0, setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
        connect: () => ({}),
        disconnect: () => {},
      }
    }
  }
  Object.defineProperty(window, "AudioContext", {
    configurable: true,
    writable: true,
    value: FakeAudioContext,
  })

  const host = {
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
  }
  mockStoredPrefs = { globalDefaultChannels: ["center", "toast"], soundMode: "directed" }

  // Ambient info toast stays silent under default directed mode
  await notify({ source: "session", level: "info", title: "Ambient info" }, host)
  expect(oscCount).toBe(0)

  // Directed approval toast chimes
  await notify({ source: "session", level: "warning", title: "Approval", directed: true }, host)
  expect(oscCount).toBeGreaterThan(0)

  // Sound mode "off" silences even critical toasts
  __resetNotificationSoundForTesting()
  oscCount = 0
  mockStoredPrefs = { globalDefaultChannels: ["center", "toast"], soundMode: "off" }
  await notify({ source: "system", level: "critical", title: "Muted", directed: true }, host)
  expect(oscCount).toBe(0)
})
