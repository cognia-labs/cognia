import { fireEvent, render, waitFor } from "@testing-library/react"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const attachMock = jest.fn(() => jest.fn())
const setPwaUpdateStatusMock = jest.fn()
jest.mock("@/lib/pwa/install-state", () => ({
  attachInstallListeners: () => attachMock(),
  setPwaUpdateStatus: (...args: unknown[]) => setPwaUpdateStatusMock(...args),
}))

const detectPlatformMock = jest.fn(() => "web")
jest.mock("@/lib/platform/detect", () => ({
  detectPlatform: () => detectPlatformMock(),
}))

const trackEventMock = jest.fn<Promise<boolean>, unknown[]>(async () => true)
jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: (...a: unknown[]) => trackEventMock(...a),
}))

const toastInfo = jest.fn()
const registrationWarn = jest.fn()
jest.mock("@cognia/logging", () => ({
  loggers: { shell: { warn: (...args: unknown[]) => registrationWarn(...args) } },
}))
jest.mock("sonner", () => ({
  toast: { info: (...a: unknown[]) => toastInfo(...a) },
}))

const runtimeNamespace = jest.fn()
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: async (namespace: string) => {
    runtimeNamespace(namespace)
    return (key: string) => `${namespace}.${key}`
  },
}))

import { PwaLifecycleInitializer } from "./pwa-lifecycle-initializer"

const registerWorker = jest.fn().mockResolvedValue(undefined)

interface SwStub {
  controller: object | null
  listeners: Map<string, Set<EventListener>>
  addEventListener: (type: string, cb: EventListener) => void
  removeEventListener: (type: string, cb: EventListener) => void
  fire: (type: string) => void
}

function stubServiceWorker(controller: object | null): SwStub {
  const listeners = new Map<string, Set<EventListener>>()
  const stub: SwStub = {
    controller,
    listeners,
    addEventListener: (type, cb) => {
      const bucket = listeners.get(type) ?? new Set<EventListener>()
      bucket.add(cb)
      listeners.set(type, bucket)
    },
    removeEventListener: (type, cb) => {
      listeners.get(type)?.delete(cb)
    },
    fire: (type) => {
      for (const cb of listeners.get(type) ?? []) cb(new Event(type))
    },
  }
  Object.defineProperty(window.navigator, "serviceWorker", {
    writable: true,
    configurable: true,
    value: stub,
  })
  return stub
}

beforeEach(() => {
  attachMock.mockClear()
  detectPlatformMock.mockReturnValue("web")
  trackEventMock.mockClear()
  toastInfo.mockClear()
  runtimeNamespace.mockClear()
  registerWorker.mockClear()
  registrationWarn.mockClear()
  Object.assign(window, { serwist: { register: registerWorker } })
})

describe("<PwaLifecycleInitializer />", () => {
  it("reloads only the static offline fallback when connectivity returns (U25)", () => {
    const html = readFileSync(join(process.cwd(), "public/offline.html"), "utf8")
    const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]
    const offlineWindow = new EventTarget()
    const reload = jest.fn()
    new Function("window", "location", "navigator", "document", script)(
      offlineWindow,
      { reload },
      { language: "en" },
      {}
    )
    offlineWindow.dispatchEvent(new Event("online"))
    expect(reload).toHaveBeenCalledTimes(1)
  })
  it("does not attach a reload handler to online events in the app shell (U25)", () => {
    const addListener = jest.spyOn(window, "addEventListener")
    stubServiceWorker(null)
    render(<PwaLifecycleInitializer />)
    fireEvent(window, new Event("online"))
    expect(addListener.mock.calls.filter(([event]) => event === "online")).toEqual([])
    addListener.mockRestore()
  })

  it("attaches the install capture on the web shell and renders nothing", () => {
    stubServiceWorker(null)
    const { container } = render(<PwaLifecycleInitializer />)
    expect(container).toBeEmptyDOMElement()
    expect(attachMock).toHaveBeenCalledTimes(1)
    expect(registerWorker).toHaveBeenCalledTimes(1)
  })

  it.each(["tauri", "capacitor"])("does not register a PWA worker in %s", (platform) => {
    detectPlatformMock.mockReturnValue(platform)
    render(<PwaLifecycleInitializer />)
    expect(attachMock).not.toHaveBeenCalled()
    expect(registerWorker).not.toHaveBeenCalled()
  })

  it("keeps a failed web registration from rejecting into app startup", async () => {
    stubServiceWorker(null)
    registerWorker.mockRejectedValueOnce(new Error("registration unavailable"))
    render(<PwaLifecycleInitializer />)
    await waitFor(() => expect(registrationWarn).toHaveBeenCalledTimes(1))
    expect(attachMock).toHaveBeenCalledTimes(1)
  })

  it("reports app.pwa.installed on the appinstalled event", () => {
    stubServiceWorker(null)
    render(<PwaLifecycleInitializer />)
    fireEvent(window, new Event("appinstalled"))
    expect(trackEventMock).toHaveBeenCalledWith("app.pwa.installed", {})
  })

  it("does not toast on the first controllerchange (initial activation)", () => {
    const sw = stubServiceWorker(null)
    render(<PwaLifecycleInitializer />)
    sw.fire("controllerchange")
    expect(toastInfo).not.toHaveBeenCalled()
  })

  it("toasts from the full catalog when a new worker takes over an already-controlled page", async () => {
    const sw = stubServiceWorker({ old: true })
    render(<PwaLifecycleInitializer />)
    sw.fire("controllerchange")
    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1))
    // Above AccountGate the provider holds only startup messages, so the toast
    // must not depend on a `settings` namespace from the React provider.
    expect(runtimeNamespace).toHaveBeenCalledWith("settings.about.install")
    expect(toastInfo).toHaveBeenCalledWith(
      "settings.about.install.updateReady",
      expect.objectContaining({
        action: expect.objectContaining({ label: "settings.about.install.reloadNow" }),
      })
    )
  })

  it("toasts on every later change once the page has a controller", async () => {
    const sw = stubServiceWorker(null)
    render(<PwaLifecycleInitializer />)
    sw.fire("controllerchange") // first activation — silent
    sw.fire("controllerchange") // a real update
    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1))
  })

  it("detaches listeners on unmount", () => {
    const sw = stubServiceWorker({ old: true })
    const { unmount } = render(<PwaLifecycleInitializer />)
    unmount()
    sw.fire("controllerchange")
    expect(toastInfo).not.toHaveBeenCalled()
    expect(trackEventMock).not.toHaveBeenCalled()
  })

  it("prompts on a waiting worker and triggers messageSkipWaiting only when user confirms (HU-01)", async () => {
    const waitingListeners = new Set<() => void>()
    const messageSkipWaiting = jest.fn()
    Object.assign(window, {
      serwist: {
        register: registerWorker,
        addEventListener: (type: string, cb: () => void) => {
          if (type === "waiting") waitingListeners.add(cb)
        },
        removeEventListener: (type: string, cb: () => void) => {
          if (type === "waiting") waitingListeners.delete(cb)
        },
        messageSkipWaiting,
      },
    })
    stubServiceWorker({ old: true })
    render(<PwaLifecycleInitializer />)

    for (const cb of waitingListeners) cb()
    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1))
    expect(toastInfo).toHaveBeenCalledWith(
      "settings.about.install.updateWaiting",
      expect.objectContaining({
        action: expect.objectContaining({ label: "settings.about.install.reloadNow" }),
      })
    )
    expect(messageSkipWaiting).not.toHaveBeenCalled()

    const opts = toastInfo.mock.calls[0][1] as { action: { onClick: () => void } }
    opts.action.onClick()
    expect(messageSkipWaiting).toHaveBeenCalledTimes(1)
  })

  it("detects an already-waiting service worker on mount and posts SKIP_WAITING on confirm (HU-01)", async () => {
    const postMessage = jest.fn()
    Object.assign(window, { serwist: { register: registerWorker } })
    const sw = stubServiceWorker({ old: true })
    Object.assign(sw, {
      getRegistration: jest.fn().mockResolvedValue({ waiting: { postMessage } }),
    })
    render(<PwaLifecycleInitializer />)

    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1))
    const opts = toastInfo.mock.calls[0][1] as { action: { onClick: () => void } }
    opts.action.onClick()
    await waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" }))
  })

  it("prefers posting SKIP_WAITING to registration.waiting over serwist.messageSkipWaiting before register settles (HU-01 P1)", async () => {
    const postMessage = jest.fn()
    const messageSkipWaiting = jest.fn()
    Object.assign(window, {
      serwist: { register: registerWorker, messageSkipWaiting },
    })
    const sw = stubServiceWorker({ old: true })
    Object.assign(sw, {
      getRegistration: jest.fn().mockResolvedValue({ waiting: { postMessage } }),
    })
    render(<PwaLifecycleInitializer />)

    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1))
    expect(toastInfo).toHaveBeenCalledWith(
      "settings.about.install.updateWaiting",
      expect.objectContaining({ duration: Infinity })
    )
    const opts = toastInfo.mock.calls[0][1] as { action: { onClick: () => void } }
    opts.action.onClick()
    await waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" }))
    expect(messageSkipWaiting).not.toHaveBeenCalled()
  })

  it("does not duplicate waiting toasts when serwist waiting fires before getRegistration resolves (HU-01)", async () => {
    const waitingListeners: Array<() => void> = []
    let resolveReg!: (value: { waiting: { postMessage: jest.Mock } }) => void
    const postMessage = jest.fn()
    Object.assign(window, {
      serwist: {
        register: registerWorker,
        addEventListener: (type: string, cb: () => void) => {
          if (type === "waiting") waitingListeners.push(cb)
        },
        removeEventListener: jest.fn(),
      },
    })
    const sw = stubServiceWorker({ old: true })
    Object.assign(sw, {
      getRegistration: jest.fn(
        () =>
          new Promise<{ waiting: { postMessage: jest.Mock } }>((resolve) => {
            resolveReg = resolve
          })
      ),
    })
    render(<PwaLifecycleInitializer />)

    for (const cb of waitingListeners) cb()
    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1))

    resolveReg({ waiting: { postMessage } })
    await new Promise((r) => setTimeout(r, 10))
    expect(toastInfo).toHaveBeenCalledTimes(1)
  })

  it("resets waiting state on controllerchange and sends SKIP_WAITING to the fresh worker on a later update (HU-01)", async () => {
    const waitingListeners: Array<(event?: { sw?: { postMessage: jest.Mock } }) => void> = []
    const workerV2 = { postMessage: jest.fn() }
    const workerV3 = { postMessage: jest.fn() }
    let currentWaiting = workerV2
    Object.assign(window, {
      serwist: {
        register: registerWorker,
        addEventListener: (
          type: string,
          cb: (event?: { sw?: { postMessage: jest.Mock } }) => void
        ) => {
          if (type === "waiting") waitingListeners.push(cb)
        },
        removeEventListener: jest.fn(),
      },
    })
    const sw = stubServiceWorker({ old: true })
    Object.assign(sw, {
      getRegistration: jest.fn(async () => ({ waiting: currentWaiting })),
    })
    render(<PwaLifecycleInitializer />)

    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1))
    // Another tab activated v2; this tab stays open and sees controllerchange.
    sw.fire("controllerchange")
    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(2))

    // Later v3 arrives waiting; this tab must notify again and message v3, not v2.
    currentWaiting = workerV3
    for (const cb of waitingListeners) cb({ sw: workerV3 })
    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(3))
    const v3Opts = toastInfo.mock.calls[2][1] as { action: { onClick: () => void } }
    v3Opts.action.onClick()
    await waitFor(() => expect(workerV3.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" }))
    expect(workerV2.postMessage).not.toHaveBeenCalled()
  })

  it("notifies for a replacement waiting worker even if no controllerchange occurred after an untyped waiting event (HU-01)", async () => {
    const waitingListeners: Array<(event?: { sw?: { postMessage: jest.Mock } }) => void> = []
    const workerV3 = { postMessage: jest.fn() }
    Object.assign(window, {
      serwist: {
        register: registerWorker,
        addEventListener: (
          type: string,
          cb: (event?: { sw?: { postMessage: jest.Mock } }) => void
        ) => {
          if (type === "waiting") waitingListeners.push(cb)
        },
        removeEventListener: jest.fn(),
      },
    })
    stubServiceWorker({ old: true })
    render(<PwaLifecycleInitializer />)

    for (const cb of waitingListeners) cb()
    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1))

    // Later v3 replaces v2 without controllerchange; must notify again.
    for (const cb of waitingListeners) cb({ sw: workerV3 })
    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(2))
  })

  it("does not fall through to serwist.messageSkipWaiting when registration has no waiting worker left (HU-01)", async () => {
    const waitingListeners: Array<() => void> = []
    const messageSkipWaiting = jest.fn()
    Object.assign(window, {
      serwist: {
        register: registerWorker,
        addEventListener: (type: string, cb: () => void) => {
          if (type === "waiting") waitingListeners.push(cb)
        },
        removeEventListener: jest.fn(),
        messageSkipWaiting,
      },
    })
    const sw = stubServiceWorker({ old: true })
    Object.assign(sw, {
      getRegistration: jest.fn(async () => ({ waiting: null })),
    })
    render(<PwaLifecycleInitializer />)

    for (const cb of waitingListeners) cb()
    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1))

    // Another tab already activated the worker: clicking the old toast must not arm stale reloadRequested via messageSkipWaiting.
    const opts = toastInfo.mock.calls[0][1] as { action: { onClick: () => void } }
    opts.action.onClick()
    await new Promise((r) => setTimeout(r, 10))
    expect(messageSkipWaiting).not.toHaveBeenCalled()
  })
})
