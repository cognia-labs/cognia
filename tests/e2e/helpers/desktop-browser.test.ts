import { mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import type { Page } from "@playwright/test"
import { startLocalRuntime } from "../../../services/workspace-runtime/src/local-runtime.mjs"
import { startDesktopBrowser } from "../external-services/desktop-browser"

jest.mock("node:fs/promises", () => ({
  ...jest.requireActual("node:fs/promises"),
  mkdtemp: jest.fn(),
  rm: jest.fn(),
}))
jest.mock("@playwright/test", () => ({ chromium: { launchPersistentContext: jest.fn() } }))
jest.mock("../../../services/workspace-runtime/src/local-runtime.mjs", () => ({
  startLocalRuntime: jest.fn(),
}))

const start = startLocalRuntime as jest.Mock
const root = "mock-profile-root"

function fakeRuntime(port = 54123) {
  const listeners = new Set<(event: { type: string }) => void>()
  return {
    address: { port },
    close: jest.fn(async () => {}),
    browserService: {
      subscribeEvents(listener: (event: { type: string }) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    emit(type: string) {
      for (const send of listeners) send({ type })
    },
    listeners,
  }
}

beforeEach(() => {
  jest.mocked(mkdtemp).mockResolvedValue(root)
  jest.mocked(rm).mockResolvedValue(undefined)
  start.mockReset()
})

afterEach(() => {
  jest.restoreAllMocks()
  jest.clearAllMocks()
})

it("disposes of the site profile even if runtime startup fails", async () => {
  start.mockRejectedValueOnce(new Error("boot failed"))
  await expect(startDesktopBrowser({})).rejects.toThrow("boot failed")
  expect(rm).toHaveBeenCalledWith(root, expect.objectContaining({ recursive: true }))
})

it("boots the desktop plugin runtime against an empty private directory", async () => {
  start.mockResolvedValue(fakeRuntime())
  const exposeFunction = jest.fn()
  const page = { exposeFunction, addInitScript: jest.fn() } as unknown as Page
  const desktop = await startDesktopBrowser({})
  try {
    await desktop.install(page)
    const ipc = exposeFunction.mock.calls[0][1]
    const { ok: directory } = await ipc("plugin_get_directory", {})
    expect(directory).toBe(path.join(root, "plugins"))
    expect(await ipc("plugin_scan_directory", { directory })).toEqual({ ok: [] })
    expect(await ipc("plugin_scan_directory", { directory: "other-profile" })).toMatchObject({
      error: expect.any(String),
    })
    expect(await ipc("recovery_startup_begin", {})).toMatchObject({
      ok: { mode: "normal", plugins: [], skipUserPlugins: false, replaysHeld: false },
    })
  } finally {
    await desktop.close()
  }
})

it("records event names before the page listens and cleans up after a failed shutdown", async () => {
  const runtime = fakeRuntime()
  start.mockResolvedValueOnce(runtime)
  const desktop = await startDesktopBrowser({})
  runtime.emit("pages.changed")
  runtime.close.mockRejectedValueOnce(new Error("shutdown failed"))
  await expect(desktop.close()).rejects.toThrow("shutdown failed")
  expect(rm).toHaveBeenCalledWith(root, expect.objectContaining({ recursive: true }))
  expect(desktop.events).toEqual(["pages.changed"])
  expect(runtime.listeners.size).toBe(0)
})

it("retires only the cancelled stream and aborts polling on shutdown", async () => {
  const runtime = fakeRuntime()
  start.mockResolvedValueOnce(runtime)
  const subscriptions: { type: string; payload: unknown }[] = []
  const active = new Set<AbortSignal>()
  jest.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    const signal = options!.signal!
    if (String(url).endsWith("/v1/control")) {
      subscriptions.push(JSON.parse(String(options?.body)))
      return Response.json({ payload: {} })
    }
    return new Promise<Response>((_, reject) => {
      signal.throwIfAborted()
      active.add(signal)
      signal.addEventListener(
        "abort",
        () => {
          active.delete(signal)
          reject(signal.reason)
        },
        { once: true }
      )
    })
  })
  const exposeFunction = jest.fn()
  const page = { exposeFunction, addInitScript: jest.fn() } as unknown as Page
  const desktop = await startDesktopBrowser({})
  try {
    await desktop.install(page)
    const ipc = exposeFunction.mock.calls[0][1]
    const sessionId = "session"
    for (const subscriptionId of ["previous", "current"]) {
      await ipc("browser_local_frames_subscribe", { sessionId, subscriptionId, channel: 1 })
    }
    await new Promise<void>((done) => setImmediate(done))
    await ipc("browser_local_frames_unsubscribe", { subscriptionId: "previous" })
    await new Promise<void>((done) => setImmediate(done))
    expect(subscriptions.map(({ type, payload }) => ({ type, payload }))).toEqual([
      { type: "browser.screencast.start", payload: { sessionId, streamId: "previous" } },
      { type: "browser.screencast.start", payload: { sessionId, streamId: "current" } },
      { type: "browser.screencast.stop", payload: { sessionId, streamId: "previous" } },
    ])
    expect(active.size).toBe(2)
  } finally {
    await desktop.close()
  }
  expect(active.size).toBe(0)
})

it("restarts the browser runtime against the same profile and disconnects old event listeners", async () => {
  const first = fakeRuntime()
  const second = fakeRuntime(54124)
  start.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  const desktop = await startDesktopBrowser({})
  try {
    const page = { exposeFunction: jest.fn(), addInitScript: jest.fn() } as unknown as Page
    jest.spyOn(globalThis, "fetch").mockImplementation(
      async (_, options) =>
        new Promise<Response>((_, reject) => {
          const signal = options!.signal!
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        })
    )
    await desktop.install(page)
    await desktop.restart(page)
    expect(first.close).toHaveBeenCalledTimes(1)
    expect(first.listeners.size).toBe(0)
    expect(second.listeners.size).toBe(1)
    expect(start.mock.calls[1][0].config.profilesRoot).toBe(
      start.mock.calls[0][0].config.profilesRoot
    )
    expect(rm).not.toHaveBeenCalled()
    first.emit("stale")
    second.emit("pages.changed")
    expect(desktop.events).toEqual(["pages.changed"])
  } finally {
    await desktop.close()
  }
  expect(second.close).toHaveBeenCalledTimes(1)
  expect(rm).toHaveBeenCalledTimes(1)
})
