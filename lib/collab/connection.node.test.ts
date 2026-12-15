/** @jest-environment node */
import { installFakeIndexedDb } from "@/lib/headless/node-indexeddb"
import {
  forgetCollabConnection,
  loadCollabConnection,
  saveCollabConnection,
  subscribeCollabConnection,
} from "./connection"
import { installCollabNotificationsSync } from "./notifications-sync"

it.each([true, false])(
  "runs connection and notification subscriptions with brain events = %s",
  async (events) => {
    await installFakeIndexedDb()
    expect(window).toBe(globalThis)
    const shim = window
    if (!events) {
      // Older brains expose storage on window without an event target.
      Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true })
      expect(window.addEventListener).toBeUndefined()
    }
    try {
      const changed = jest.fn()
      const stopConnection = subscribeCollabConnection(changed)
      saveCollabConnection("shim-account", { baseUrl: "https://collab.test" })
      expect(loadCollabConnection("shim-account")).toEqual({ baseUrl: "https://collab.test" })
      forgetCollabConnection("shim-account")
      expect(loadCollabConnection("shim-account")).toBeNull()
      stopConnection()
      expect(changed).toHaveBeenCalledTimes(events ? 2 : 0)

      const resolve = jest.fn().mockResolvedValue(null)
      const detachReads = jest.fn()
      const detachSignals = jest.fn()
      const stop = installCollabNotificationsSync("shim-account", {
        resolve,
        installReadPropagation: () => detachReads,
        subscribeSignals: () => detachSignals,
      })
      await Promise.resolve()
      expect(resolve).toHaveBeenCalledWith("shim-account")
      stop()
      expect(detachReads).toHaveBeenCalledTimes(1)
      expect(detachSignals).toHaveBeenCalledTimes(1)
    } finally {
      if (!events)
        Object.defineProperty(globalThis, "window", {
          value: shim,
          configurable: true,
          writable: true,
        })
    }
  }
)
