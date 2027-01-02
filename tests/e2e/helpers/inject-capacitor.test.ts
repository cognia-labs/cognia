import type { Page } from "@playwright/test"
import {
  injectCapacitor,
  SECURE_STORAGE_MISSING_ITEM,
  type CapacitorAppWindow,
} from "./inject-capacitor"

interface SecureStorage {
  set(input: { key: string; value: string }): Promise<unknown>
  get(input: { key: string }): Promise<{ value: string }>
  remove(input: { key: string }): Promise<unknown>
  clear(): Promise<unknown>
}

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow)
  else Reflect.deleteProperty(globalThis, "window")
})

async function fixture(
  persistSecureStorage?: boolean,
  secureStorage: Record<string, string> = { initial: "value" }
) {
  const data = new Map<string, string>()
  const sessionStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value)
    },
    clear: () => data.clear(),
  }
  let boot!: () => void
  const page = {
    addInitScript: async (callback: (arg: unknown) => void, arg: unknown) => {
      boot = () => callback(arg)
    },
  } as unknown as Page
  await injectCapacitor(page, { persistSecureStorage, secureStorage })
  return ({ embedded = false, pathname = "/" } = {}) => {
    const leaving: Array<() => void> = []
    const next = {
      sessionStorage,
      location: { pathname },
      RTCPeerConnection: class {},
      addEventListener: (event: string, listener: () => void) => {
        if (event === "pagehide") leaving.push(listener)
      },
    } as unknown as {
      top: unknown
      RTCPeerConnection?: unknown
      sessionStorage: typeof sessionStorage
      Capacitor: {
        Plugins: {
          SecureStoragePlugin: SecureStorage
          NativeBiometric: { verifyIdentity(): Promise<void> }
          App: { getLaunchUrl(): Promise<{ url: string } | null> }
          CogniaShareIntake: {
            pending(): Promise<{ shares: { shareId: string; createdAt: number }[] }>
            take(options: { shareId: string }): Promise<unknown>
            release(options: { shareId: string }): Promise<void>
          }
        }
      }
      __cogniaCapMock: CapacitorAppWindow["__cogniaCapMock"] & {
        clearSecureStorage(): void
        setBiometricVerify(ok: boolean): void
        biometricAttempts(): number
      }
    }
    next.top = embedded ? {} : next
    Object.defineProperty(globalThis, "window", { configurable: true, value: next })
    boot()
    return {
      rtc: next.RTCPeerConnection,
      storage: next.Capacitor.Plugins.SecureStoragePlugin,
      biometric: next.Capacitor.Plugins.NativeBiometric,
      app: next.Capacitor.Plugins.App,
      intake: next.Capacitor.Plugins.CogniaShareIntake,
      mock: next.__cogniaCapMock,
      sessionStorage,
      leave: () => leaving.forEach((listener) => listener()),
    }
  }
}

it("keeps LAN discovery local to the injected mDNS on the pairing page", async () => {
  const boot = await fixture()
  expect(boot({ pathname: "/pair" }).rtc).toBeUndefined()
  expect(boot({ pathname: "/pair/" }).rtc).toBeUndefined()
  expect(boot().rtc).toBeDefined()
})

it("identifies the Host selected by the fixture separately for each account", async () => {
  const boot = await fixture(true, {
    "cognia.companion.hosts.v2": JSON.stringify({
      version: 2,
      active: { first: "first:studio", second: "second:office" },
      hosts: {
        "first:studio": { hostId: "studio" },
        "second:office": { hostId: "office" },
      },
    }),
  })
  const { mock } = boot()
  expect(mock.seededHostId("first")).toBe("studio")
  expect(mock.seededHostId("second")).toBe("office")
  expect(mock.seededHostId("unpaired")).toBeUndefined()
  expect((await fixture())().mock.seededHostId("first")).toBeUndefined()
})

it("replays the Activity launch URL when the web document is recreated", async () => {
  const boot = await fixture()
  const page = boot()
  await expect(page.app.getLaunchUrl()).resolves.toBeNull()
  const url = "cognia://share?text=note&shareId=share-123"
  page.mock.setLaunchUrl(url)
  await expect(boot().app.getLaunchUrl()).resolves.toEqual({ url })
  await expect(boot().app.getLaunchUrl()).resolves.toEqual({ url })
})

it("keeps incoming files across reload until the app releases the matching share", async () => {
  const boot = await fixture()
  const page = boot()
  const shareId = "share-123"
  const manifest = {
    title: "A note",
    items: [{ name: "note.txt", size: 4, path: "/copy/note.txt", mimeType: "text/plain" }],
  }
  page.mock.queueFileShare(shareId, manifest)
  expect(page.mock.pendingShareIds()).toEqual([shareId])
  const { intake } = boot()
  await intake.release({ shareId: "share-other" })
  await expect(intake.pending()).resolves.toEqual({
    shares: [{ shareId, createdAt: expect.any(Number) }],
  })
  await expect(intake.take({ shareId })).resolves.toEqual({ status: "ready", ...manifest })
  await intake.release({ shareId })
  expect(boot().mock.pendingShareIds()).toEqual([])
  await expect(boot().intake.pending()).resolves.toEqual({ shares: [] })
  await expect(boot().intake.take({ shareId })).resolves.toEqual({ status: "missing" })
})

it("counts rejected and successful biometric prompts on the current document only", async () => {
  const boot = await fixture()
  const page = boot()
  expect(page.mock.biometricAttempts()).toBe(0)
  page.mock.setBiometricVerify(false)
  await expect(page.biometric.verifyIdentity()).rejects.toThrow("Biometric verification failed")
  expect(page.mock.biometricAttempts()).toBe(1)
  page.mock.setBiometricVerify(true)
  await page.biometric.verifyIdentity()
  expect(page.mock.biometricAttempts()).toBe(2)
  expect(boot().mock.biometricAttempts()).toBe(0)
})

it("preserves paired synthetic credentials across documents by default", async () => {
  const boot = await fixture()
  await boot().storage.set({ key: "paired-device", value: "synthetic-private-key" })
  await expect(boot().storage.get({ key: "paired-device" })).resolves.toEqual({
    value: "synthetic-private-key",
  })
})

it("keeps credentials when a database reset clears the page's storage", async () => {
  const boot = await fixture()
  const page = boot()
  await page.storage.set({ key: "device-secret", value: "synthetic" })
  page.sessionStorage.clear()
  page.leave()
  await expect(boot().storage.get({ key: "device-secret" })).resolves.toEqual({
    value: "synthetic",
  })
})

it("never lets an embedded frame overwrite the page's credentials", async () => {
  const boot = await fixture()
  const frame = boot({ embedded: true })
  await boot().storage.set({ key: "device-secret", value: "synthetic" })
  frame.leave()
  await expect(boot().storage.get({ key: "device-secret" })).resolves.toEqual({
    value: "synthetic",
  })
})

it("re-creates the initial credentials for every document when asked to", async () => {
  const boot = await fixture(false)
  await boot().storage.set({ key: "paired-device", value: "synthetic-private-key" })
  await expect(boot().storage.get({ key: "paired-device" })).rejects.toThrow(
    SECURE_STORAGE_MISSING_ITEM
  )
})

it("persists deletion and clearing without resurrecting initial credentials", async () => {
  const boot = await fixture(true)
  await boot().storage.remove({ key: "initial" })
  await expect(boot().storage.get({ key: "initial" })).rejects.toThrow(SECURE_STORAGE_MISSING_ITEM)
  await boot().storage.set({ key: "later", value: "value" })
  await boot().storage.clear()
  await expect(boot().storage.get({ key: "later" })).rejects.toThrow(SECURE_STORAGE_MISSING_ITEM)
  await boot().storage.set({ key: "last", value: "value" })
  boot().mock.clearSecureStorage()
  await expect(boot().storage.get({ key: "last" })).rejects.toThrow(SECURE_STORAGE_MISSING_ITEM)
})

it("rejects removing an absent key, as the real plugin does", async () => {
  const boot = await fixture(false)
  await expect(boot().storage.remove({ key: "never-set" })).rejects.toThrow(
    SECURE_STORAGE_MISSING_ITEM
  )
})

describe("the native answers a phone gives", () => {
  type Plugins = Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>
  interface Mock {
    pushKeyboardEvent(kind: "show" | "hide", height?: number): void
    setMdnsResults(results: Array<{ host: string; port: number }>): void
    pushLocalNotificationAction(payload: { actionId: string; notification: object }): void
    pushPushNotification(notification: { id: string }): void
    pushPushNotificationAction(action: { actionId: string; notification: { id: string } }): void
    hasPushListeners(): boolean
  }

  async function phone(options: Parameters<typeof injectCapacitor>[1] = {}, userAgent = "") {
    let boot!: () => void
    const page = {
      addInitScript: async (script: (argument: unknown) => void, argument: unknown) => {
        boot = () => script(argument)
      },
    } as unknown as Page
    await injectCapacitor(page, options)
    const next = {
      navigator: { userAgent },
      sessionStorage: { getItem: () => null, setItem: () => undefined },
      addEventListener: () => undefined,
    } as unknown as {
      top: unknown
      Capacitor: { getPlatform(): string; Plugins: Plugins }
      __cogniaCapMock: Mock & CapacitorAppWindow["__cogniaCapMock"]
    }
    next.top = next
    Object.defineProperty(globalThis, "window", { configurable: true, value: next })
    boot()
    return {
      platform: next.Capacitor.getPlatform(),
      plugins: next.Capacitor.Plugins,
      mock: next.__cogniaCapMock,
    }
  }

  it("follows the emulated device unless the test explicitly picks a platform", async () => {
    const ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"
    expect((await phone({}, ios)).platform).toBe("ios")
    expect((await phone({}, "Mozilla/5.0 (Linux; Android 14; Pixel 7)")).platform).toBe("android")
    expect((await phone({ platform: "android" }, ios)).platform).toBe("android")
  })

  it("delivers both Android Back states and records window actions without touching the OS", async () => {
    const { plugins, mock } = await phone()
    const back = jest.fn()
    const lifecycle = jest.fn()
    await plugins.App.addListener("appUrlOpen", jest.fn())
    await plugins.App.addListener("appStateChange", lifecycle)
    expect(mock.hasAppListeners()).toBe(false)
    const handle = (await plugins.App.addListener("backButton", back)) as { remove(): void }
    expect(mock.hasAppListeners()).toBe(true)
    mock.pushBackButton(false)
    mock.pushBackButton()
    expect(back.mock.calls).toEqual([[{ canGoBack: false }], [{ canGoBack: true }]])
    mock.pushAppStateChange(false)
    mock.pushAppStateChange(true)
    expect(lifecycle.mock.calls).toEqual([[{ isActive: false }], [{ isActive: true }]])
    handle.remove()
    expect(mock.hasAppListeners()).toBe(false)
    mock.pushBackButton()
    expect(back).toHaveBeenCalledTimes(2)
    expect(mock.windowActions()).toEqual([])
    await plugins.App.minimizeApp()
    await plugins.App.exitApp()
    expect(mock.windowActions()).toEqual(["minimize", "exit"])
  })

  it("publishes keyboard Will and Did phases in order and removes a single listener", async () => {
    const { plugins, mock } = await phone()
    const calls: string[] = []
    const listeners = (await Promise.all(
      ["DidShow", "WillHide", "WillShow", "DidHide"].map((event) =>
        plugins.Keyboard.addListener(
          `keyboard${event}`,
          ({ keyboardHeight }: { keyboardHeight: number }) =>
            calls.push(`${event}/${keyboardHeight}`)
        )
      )
    )) as Array<{ remove(): void }>
    mock.pushKeyboardEvent("show", 300)
    mock.pushKeyboardEvent("hide")
    listeners[0].remove()
    mock.pushKeyboardEvent("show", 240)
    expect(calls).toEqual([
      "WillShow/300",
      "DidShow/300",
      "WillHide/0",
      "DidHide/0",
      "WillShow/240",
    ])
  })

  it("delivers a push and a tap to distinct subscriptions and respects removal", async () => {
    const { plugins, mock } = await phone()
    const received = jest.fn()
    const tapped = jest.fn()
    const notification = { id: "fixture-push" }
    const action = { actionId: "tap", notification }
    await plugins.PushNotifications.addListener("pushNotificationReceived", received)
    const handle = (await plugins.PushNotifications.addListener(
      "pushNotificationActionPerformed",
      tapped
    )) as { remove(): void }
    mock.pushPushNotification(notification)
    expect(received).toHaveBeenCalledWith(notification)
    expect(tapped).not.toHaveBeenCalled()
    expect(mock.hasPushListeners()).toBe(true)
    mock.pushPushNotificationAction(action)
    expect(tapped).toHaveBeenCalledWith(action)
    expect(received).toHaveBeenCalledTimes(1)
    handle.remove()
    expect(mock.hasPushListeners()).toBe(false)
    mock.pushPushNotificationAction(action)
    expect(tapped).toHaveBeenCalledTimes(1)
  })

  it("answers granted push registration immediately unless a missing token is explicit", async () => {
    const registered = jest.fn()
    const granted = await phone()
    await granted.plugins.PushNotifications.addListener("registration", registered)
    await granted.plugins.PushNotifications.register()
    expect(registered).toHaveBeenCalledWith({ value: "e2e-push-token" })

    const missing = await phone({ pushToken: null })
    await missing.plugins.PushNotifications.addListener("registration", registered)
    await missing.plugins.PushNotifications.register()
    expect(registered).toHaveBeenCalledTimes(1)

    const denied = await phone({ pushPermission: "denied" })
    await expect(denied.plugins.PushNotifications.checkPermissions()).resolves.toEqual({
      receive: "denied",
    })
    await expect(denied.plugins.PushNotifications.requestPermissions()).resolves.toEqual({
      receive: "denied",
    })
    await denied.plugins.PushNotifications.addListener("registration", registered)
    await denied.plugins.PushNotifications.register()
    expect(registered).toHaveBeenCalledTimes(1)
  })

  it("reports nearby Hosts through the watch callback, also later ones, until it stops", async () => {
    const { plugins, mock } = await phone({ mdnsResults: [{ host: "10.0.0.2", port: 7890 }] })
    const found = jest.fn()
    await plugins.ZeroConf.watch({ type: "_cognia._tcp." }, found)
    expect(found).toHaveBeenCalledTimes(1)
    expect(found).toHaveBeenLastCalledWith(expect.objectContaining({ action: "resolved" }))

    mock.setMdnsResults([{ host: "10.0.0.3", port: 7890 }])
    expect(found).toHaveBeenCalledTimes(2)
    await plugins.ZeroConf.unwatch()
    mock.setMdnsResults([{ host: "10.0.0.4", port: 7890 }])
    expect(found).toHaveBeenCalledTimes(2)
  })

  it("keeps a notification tap for the first listener, and gives it only once", async () => {
    const { plugins, mock } = await phone()
    const tap = { actionId: "tap", notification: { id: 7 } }
    mock.pushLocalNotificationAction(tap)

    const first = jest.fn()
    const second = jest.fn()
    await plugins.LocalNotifications.addListener("localNotificationActionPerformed", first)
    await plugins.LocalNotifications.addListener("localNotificationActionPerformed", second)
    expect(first).toHaveBeenCalledWith(tap)
    expect(second).not.toHaveBeenCalled()
  })

  it("answers the camera prompt as the spec says, and allows it otherwise", async () => {
    const denied = await phone({ cameraPermission: "denied" })
    await expect(denied.plugins.Camera.requestPermissions()).resolves.toMatchObject({
      camera: "denied",
    })
    const allowed = await phone()
    await expect(allowed.plugins.Camera.checkPermissions()).resolves.toMatchObject({
      camera: "granted",
    })
  })
})
