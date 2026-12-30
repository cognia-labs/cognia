/** @jest-environment jsdom */
import {
  checkNotificationPermission,
  ensureNotificationPermission,
  notify,
  onNotificationAction,
} from "./notification"

const mockLocalCall = jest.fn()
jest.mock("./transport-instance", () => ({
  ...jest.requireActual("./transport-instance"),
  localTransport: { call: (...args: unknown[]) => mockLocalCall(...args) },
}))

const mockOnAction = jest.fn()
jest.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: jest.fn(),
  requestPermission: jest.fn(),
  sendNotification: jest.fn(),
  onAction: (...args: unknown[]) => mockOnAction(...args),
}))

import {
  isPermissionGranted,
  requestPermission,
  sendNotification as sendNative,
} from "@tauri-apps/plugin-notification"

const mockedIsGranted = isPermissionGranted as jest.MockedFunction<typeof isPermissionGranted>
const mockedRequest = requestPermission as jest.MockedFunction<typeof requestPermission>
const mockedSend = sendNative as jest.MockedFunction<typeof sendNative>

const TAURI_KEY = "__TAURI_INTERNALS__"

function setTauri(on: boolean) {
  if (on) (window as unknown as Record<string, unknown>)[TAURI_KEY] = {}
  else delete (window as unknown as Record<string, unknown>)[TAURI_KEY]
}

describe("lib/tauri/notification", () => {
  let warnSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    setTauri(false)
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {})
  })

  afterEach(() => {
    setTauri(false)
    warnSpy.mockRestore()
  })

  describe("ensureNotificationPermission", () => {
    it("returns 'denied' outside Tauri", async () => {
      await expect(ensureNotificationPermission()).resolves.toBe("denied")
      expect(mockedIsGranted).not.toHaveBeenCalled()
      expect(mockedRequest).not.toHaveBeenCalled()
    })

    it("returns 'granted' immediately when already granted", async () => {
      setTauri(true)
      mockedIsGranted.mockResolvedValue(true)
      await expect(ensureNotificationPermission()).resolves.toBe("granted")
      expect(mockedRequest).not.toHaveBeenCalled()
    })

    it("requests permission and returns the result when not granted", async () => {
      setTauri(true)
      mockedIsGranted.mockResolvedValue(false)
      mockedRequest.mockResolvedValue("granted")
      await expect(ensureNotificationPermission()).resolves.toBe("granted")
      expect(mockedRequest).toHaveBeenCalledTimes(1)
    })

    it("returns 'denied' from request when user rejects", async () => {
      setTauri(true)
      mockedIsGranted.mockResolvedValue(false)
      mockedRequest.mockResolvedValue("denied")
      await expect(ensureNotificationPermission()).resolves.toBe("denied")
    })

    it("logs and returns 'default' when isPermissionGranted throws", async () => {
      setTauri(true)
      mockedIsGranted.mockRejectedValue(new Error("perm boom"))
      await expect(ensureNotificationPermission()).resolves.toBe("default")
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("ensureNotificationPermission failed"),
        expect.anything(),
        expect.objectContaining({ error: expect.objectContaining({ name: "Error" }) })
      )
    })

    it("logs and returns 'default' when requestPermission throws", async () => {
      setTauri(true)
      mockedIsGranted.mockResolvedValue(false)
      mockedRequest.mockRejectedValue(new Error("req boom"))
      await expect(ensureNotificationPermission()).resolves.toBe("default")
    })
  })

  describe("checkNotificationPermission", () => {
    it("returns denied outside Tauri", async () => {
      await expect(checkNotificationPermission()).resolves.toBe("denied")
      expect(mockedIsGranted).not.toHaveBeenCalled()
    })

    it("reflects an existing grant", async () => {
      setTauri(true)
      mockedIsGranted.mockResolvedValue(true)
      await expect(checkNotificationPermission()).resolves.toBe("granted")
    })

    it("checks an existing grant without opening the OS prompt", async () => {
      setTauri(true)
      mockedIsGranted.mockResolvedValue(false)

      await expect(checkNotificationPermission()).resolves.toBe("default")

      expect(mockedIsGranted).toHaveBeenCalledTimes(1)
      expect(mockedRequest).not.toHaveBeenCalled()
    })

    it("logs and falls back to default when the check fails", async () => {
      setTauri(true)
      mockedIsGranted.mockRejectedValue(new Error("check boom"))
      await expect(checkNotificationPermission()).resolves.toBe("default")
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("checkNotificationPermission failed"),
        expect.anything(),
        expect.objectContaining({ error: expect.objectContaining({ name: "Error" }) })
      )
    })

    it("surfaces denied when Web Notification.permission reports denied", async () => {
      setTauri(true)
      mockedIsGranted.mockResolvedValue(false)
      const prev = globalThis.Notification
      Object.defineProperty(globalThis, "Notification", {
        configurable: true,
        value: { permission: "denied" },
      })
      try {
        await expect(checkNotificationPermission()).resolves.toBe("denied")
      } finally {
        if (prev) {
          Object.defineProperty(globalThis, "Notification", { configurable: true, value: prev })
        } else {
          Reflect.deleteProperty(globalThis, "Notification")
        }
      }
    })
  })

  describe("notify", () => {
    afterEach(() => {
      expect(mockedSend).not.toHaveBeenCalled()
    })

    it("is a no-op outside Tauri", async () => {
      await notify("hi")
      expect(mockLocalCall).not.toHaveBeenCalled()
    })

    it("submits a string as a notification title on the local device", async () => {
      setTauri(true)
      await notify("hello")
      expect(mockLocalCall).toHaveBeenCalledWith("plugin:notification|notify", {
        options: { title: "hello" },
      })
    })

    it("preserves desktop notification options and the action route", async () => {
      setTauri(true)
      const opts = { title: "T", body: "B", sound: "", extra: { route: "/scheduler" } }
      await notify(opts)
      expect(mockLocalCall).toHaveBeenCalledWith("plugin:notification|notify", { options: opts })
    })

    it("waits for the host response and propagates a late rejection", async () => {
      setTauri(true)
      let rejectHost!: (error: Error) => void
      mockLocalCall.mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectHost = reject
          })
      )
      const request = notify("notice")
      expect(mockLocalCall).toHaveBeenCalledTimes(1)
      const error = new Error("host rejected the notification")
      rejectHost(error)
      await expect(request).rejects.toBe(error)
    })

    it("logs and rethrows host errors so deliveredVia stays honest (N06)", async () => {
      setTauri(true)
      mockLocalCall.mockImplementationOnce(() => {
        throw new Error("notif boom")
      })
      await expect(notify("x")).rejects.toThrow("notif boom")
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("notify failed"),
        expect.anything(),
        expect.objectContaining({ error: expect.objectContaining({ name: "Error" }) })
      )
    })
  })

  describe("onNotificationAction", () => {
    it("routes internal app paths and ignores protocol-relative URLs (F18)", async () => {
      setTauri(true)
      let cb = null as ((n: { extra?: Record<string, unknown> }) => void) | null
      const unregister = jest.fn()
      mockOnAction.mockImplementationOnce(
        async (fn: (n: { extra?: Record<string, unknown> }) => void) => {
          cb = fn
          return { unregister }
        }
      )
      const handler = jest.fn()
      const stop = await onNotificationAction(handler)
      cb?.({ extra: { route: "//evil.example" } })
      cb?.({ extra: { route: "/inbox" } })
      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledWith("/inbox")
      stop?.()
      expect(unregister).toHaveBeenCalledTimes(1)
    })
  })
})
