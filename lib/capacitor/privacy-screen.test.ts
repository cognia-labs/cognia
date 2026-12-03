/**
 * @jest-environment jsdom
 */
import {
  createSensitiveScreenController,
  sensitiveScreen,
  sensitiveScreenProtection,
  type SensitiveScreenControllerDeps,
} from "./privacy-screen"

function setup(over: Partial<SensitiveScreenControllerDeps> = {}) {
  const calls: boolean[] = []
  let resume: (() => void) | undefined
  const setSensitive = jest.fn(async ({ on }: { on: boolean }) => {
    calls.push(on)
  })
  const subscribe = jest.fn(async (handler: () => void) => {
    resume = handler
    return () => undefined
  })
  const controller = createSensitiveScreenController({
    supported: () => true,
    loader: async () => ({ setSensitive }),
    subscribeResume: subscribe,
    ...over,
  })
  return { controller, calls, setSensitive, subscribe, resume: () => resume?.() }
}

function setCapacitor(value: unknown) {
  Object.defineProperty(window, "Capacitor", { configurable: true, writable: true, value })
}

afterEach(() => {
  setCapacitor(undefined)
})

describe("sensitive screen controller", () => {
  it("protects the window while any screen holds it, nested or not", async () => {
    const { controller, calls } = setup()
    const outer = controller.acquire()
    const inner = controller.acquire()
    await controller.settled()
    expect(calls).toEqual([true])

    inner()
    await controller.settled()
    expect(calls).toEqual([true])
    expect(controller.count).toBe(1)

    outer()
    await controller.settled()
    expect(calls).toEqual([true, false])
    expect(controller.count).toBe(0)
  })

  it("ends in the state the screens want after a quick unmount and remount", async () => {
    const { controller, calls } = setup()
    const first = controller.acquire()
    first()
    const second = controller.acquire()
    await controller.settled()
    // Each native call sends the state wanted when it runs, one at a time.
    expect(calls.at(-1)).toBe(true)
    expect(controller.count).toBe(1)
    second()
    await controller.settled()
    expect(calls.at(-1)).toBe(false)
  })

  it("releases once however often the release is called", async () => {
    const { controller, calls } = setup()
    const outer = controller.acquire()
    const inner = controller.acquire()
    inner()
    inner()
    await controller.settled()
    expect(controller.count).toBe(1)
    expect(calls).toEqual([true])
    outer()
    await controller.settled()
    expect(calls).toEqual([true, false])
  })

  it("sends the state again after a failed call, on the next change or resume", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const setSensitive = jest
      .fn<Promise<void>, [{ on: boolean }]>()
      .mockRejectedValueOnce(new Error("no activity"))
      .mockResolvedValue(undefined)
    const { controller, resume } = setup({ loader: async () => ({ setSensitive }) })
    controller.acquire()
    await controller.settled()
    expect(setSensitive).toHaveBeenCalledTimes(1)

    resume()
    await controller.settled()
    expect(setSensitive).toHaveBeenCalledTimes(2)
    expect(setSensitive).toHaveBeenLastCalledWith({ on: true })
    warn.mockRestore()
  })

  it("resends the current state on every resume, and hooks resume once", async () => {
    const { controller, calls, subscribe, resume } = setup()
    const release = controller.acquire()
    controller.acquire()
    await controller.settled()
    expect(subscribe).toHaveBeenCalledTimes(1)

    resume()
    await controller.settled()
    expect(calls).toEqual([true, true])

    release()
    await controller.settled()
    resume()
    await controller.settled()
    expect(calls).toEqual([true, true, true])
  })

  it("does nothing where the native plugin does not exist (browser, desktop)", async () => {
    const loader = jest.fn()
    const subscribe = jest.fn()
    const controller = createSensitiveScreenController({
      supported: () => false,
      loader,
      subscribeResume: subscribe,
    })
    const release = controller.acquire()
    release()
    await controller.settled()
    expect(controller.count).toBe(0)
    expect(loader).not.toHaveBeenCalled()
    expect(subscribe).not.toHaveBeenCalled()
  })
})

describe("app-wide controller and platform", () => {
  it("is inert in the browser and in Tauri: no plugin call, protection none", async () => {
    setCapacitor(undefined)
    expect(sensitiveScreenProtection()).toBe("none")
    const release = sensitiveScreen.acquire()
    expect(sensitiveScreen.count).toBe(0)
    release()

    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} })
    try {
      setCapacitor({ isNativePlatform: () => true, getPlatform: () => "ios" })
      // A stray Capacitor marker in a Tauri webview is still the desktop.
      expect(sensitiveScreenProtection()).toBe("none")
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
    }
  })

  it("reports the phone platform and drives the app-local plugin there", async () => {
    const setSensitive = jest.fn(async () => undefined)
    setCapacitor({
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: { CogniaPrivacy: { setSensitive } },
    })
    expect(sensitiveScreenProtection()).toBe("android")
    const release = sensitiveScreen.acquire()
    await sensitiveScreen.settled()
    expect(setSensitive).toHaveBeenLastCalledWith({ on: true })
    release()
    await sensitiveScreen.settled()
    expect(setSensitive).toHaveBeenLastCalledWith({ on: false })
  })

  it("keeps working, logging, when the shell lacks the plugin", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    setCapacitor({ isNativePlatform: () => true, getPlatform: () => "ios", Plugins: {} })
    const release = sensitiveScreen.acquire()
    await sensitiveScreen.settled()
    expect(sensitiveScreen.count).toBe(1)
    release()
    await sensitiveScreen.settled()
    expect(sensitiveScreen.count).toBe(0)
    warn.mockRestore()
  })
})
