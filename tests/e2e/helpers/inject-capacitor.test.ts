import type { Page } from "@playwright/test"
import { injectCapacitor, SECURE_STORAGE_MISSING_ITEM } from "./inject-capacitor"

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

async function fixture(persistSecureStorage?: boolean) {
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
  await injectCapacitor(page, { persistSecureStorage, secureStorage: { initial: "value" } })
  return ({ embedded = false } = {}) => {
    const leaving: Array<() => void> = []
    const next = {
      sessionStorage,
      addEventListener: (event: string, listener: () => void) => {
        if (event === "pagehide") leaving.push(listener)
      },
    } as unknown as {
      top: unknown
      sessionStorage: typeof sessionStorage
      Capacitor: { Plugins: { SecureStoragePlugin: SecureStorage } }
      __cogniaCapMock: { clearSecureStorage(): void }
    }
    next.top = embedded ? {} : next
    Object.defineProperty(globalThis, "window", { configurable: true, value: next })
    boot()
    return {
      storage: next.Capacitor.Plugins.SecureStoragePlugin,
      mock: next.__cogniaCapMock,
      sessionStorage,
      leave: () => leaving.forEach((listener) => listener()),
    }
  }
}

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
    setMdnsResults(results: Array<{ host: string; port: number }>): void
    pushLocalNotificationAction(payload: { actionId: string; notification: object }): void
  }

  async function phone(options: Parameters<typeof injectCapacitor>[1] = {}) {
    let boot!: () => void
    const page = {
      addInitScript: async (script: (argument: unknown) => void, argument: unknown) => {
        boot = () => script(argument)
      },
    } as unknown as Page
    await injectCapacitor(page, options)
    const next = {
      sessionStorage: { getItem: () => null, setItem: () => undefined },
      addEventListener: () => undefined,
    } as unknown as { top: unknown; Capacitor: { Plugins: Plugins }; __cogniaCapMock: Mock }
    next.top = next
    Object.defineProperty(globalThis, "window", { configurable: true, value: next })
    boot()
    return { plugins: next.Capacitor.Plugins, mock: next.__cogniaCapMock }
  }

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
