import type { Page } from "@playwright/test"
import { configureTauriTimeouts, findTauriMainPage, gotoTauri, invokeTauri } from "./tauri-page"

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
function mockPage(url: string, label?: string) {
  const invoke = jest.fn(async (command: string, args: unknown) => ({ command, args }))
  const internals = label ? { metadata: { currentWebview: { label } }, invoke } : undefined
  const goto = jest.fn()
  const evaluate = jest.fn((callback: (input: unknown) => unknown, args?: unknown) => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { __TAURI_INTERNALS__: internals },
    })
    return Promise.resolve(callback(args))
  })
  return {
    page: { url: () => url, goto, evaluate, isClosed: () => false } as unknown as Page,
    invoke,
    goto,
    evaluate,
  }
}

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow)
  else Reflect.deleteProperty(globalThis, "window")
})

it("applies bounded project action and navigation timeouts to an attached page", () => {
  const page = { setDefaultTimeout: jest.fn(), setDefaultNavigationTimeout: jest.fn() }
  configureTauriTimeouts(page, { actionTimeout: 2300, navigationTimeout: 4100 })
  expect(page.setDefaultTimeout).toHaveBeenCalledWith(2300)
  expect(page.setDefaultNavigationTimeout).toHaveBeenCalledWith(4100)
  configureTauriTimeouts(page, {})
  expect(page.setDefaultTimeout).toHaveBeenLastCalledWith(20_000)
  expect(page.setDefaultNavigationTimeout).toHaveBeenLastCalledWith(45_000)
})

test("selects the packaged main webview, ignoring startup, overlays and browser tabs", async () => {
  const blank = mockPage("about:blank")
  const dev = mockPage("http://localhost:3000/", "main")
  const pet = mockPage("http://tauri.localhost/pet-overlay", "pet")
  const noIpc = mockPage("https://tauri.localhost/")
  const main = mockPage("http://tauri.localhost/onboarding", "main")
  const other = [blank.page, dev.page, pet.page, noIpc.page]
  expect(await findTauriMainPage(other)).toBeUndefined()
  expect(await findTauriMainPage([...other, main.page])).toBe(main.page)
  expect(blank.evaluate).not.toHaveBeenCalled()
  expect(dev.evaluate).not.toHaveBeenCalled()
})

test("a stalled overlay cannot block discovery or accumulate more CDP calls on each poll", async () => {
  jest.useFakeTimers()
  try {
    const pet = mockPage("http://tauri.localhost/pet-overlay", "pet")
    const main = mockPage("http://tauri.localhost/", "main")
    pet.evaluate.mockReturnValue(new Promise(() => {}))
    const loading = findTauriMainPage([pet.page])
    await jest.advanceTimersByTimeAsync(500)
    await expect(loading).resolves.toBeUndefined()
    await expect(findTauriMainPage([pet.page, main.page])).resolves.toBe(main.page)
    expect(pet.evaluate).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
  } finally {
    jest.useRealTimers()
  }
})

test("rechecks a navigating webview and reports unexpected CDP failures", async () => {
  const main = mockPage("https://tauri.localhost/", "main")
  main.evaluate.mockRejectedValueOnce(new Error("Execution context was destroyed"))
  await expect(findTauriMainPage([main.page])).resolves.toBeUndefined()
  await expect(findTauriMainPage([main.page])).resolves.toBe(main.page)
  main.evaluate.mockRejectedValueOnce(new Error("CDP disconnected"))
  await expect(findTauriMainPage([main.page])).rejects.toThrow("CDP disconnected")
})

test.each(["http", "https"])(
  "navigates on the native %s origin without a context baseURL",
  async (scheme) => {
    const { page, goto } = mockPage(`${scheme}://tauri.localhost/?session=abc`, "main")
    await gotoTauri(page, "/settings?section=desktop")
    expect(goto).toHaveBeenCalledWith(`${scheme}://tauri.localhost/settings?section=desktop`, {
      waitUntil: "domcontentloaded",
    })
  }
)

test("refuses a cross-origin route, even when it starts with a slash", async () => {
  const { page, goto } = mockPage("http://tauri.localhost/", "main")
  await expect(gotoTauri(page, "//example.invalid/")).rejects.toThrow(/origin/)
  expect(goto).not.toHaveBeenCalled()
})

test("delegates command arguments and response directly to the existing IPC bridge", async () => {
  const { page, invoke } = mockPage("https://tauri.localhost/", "main")
  const args = { pluginId: "e2e" }
  await expect(invokeTauri(page, "plugin_permission_list", args)).resolves.toEqual({
    command: "plugin_permission_list",
    args,
  })
  expect(invoke).toHaveBeenCalledTimes(1)
})

test("keeps the native rejection message across the renderer boundary", async () => {
  const { page, invoke } = mockPage("https://tauri.localhost/", "main")
  invoke.mockRejectedValueOnce("plugin permission account changed")
  await expect(invokeTauri(page, "plugin_permission_grant")).rejects.toThrow(
    "plugin permission account changed"
  )
})
