const prefs = new Map<string, unknown>()
const writePref = jest.fn(async (key: string, value: unknown) => {
  prefs.set(key, value)
})
const readPref = jest.fn(async (key: string) => prefs.get(key) ?? null)
jest.mock("@/lib/tauri/store", () => ({
  readPref: (key: string) => readPref(key),
  writePref: (key: string, value: unknown) => writePref(key, value),
}))

const start = jest.fn()
const stop = jest.fn()
jest.mock("@/lib/tauri/selection-toolbar", () => ({
  SELECTION_TOOLBAR_MODE_PREF: "mode",
  SELECTION_TOOLBAR_ACTIVE_MODE_PREF: "activeMode",
  SELECTION_TOOLBAR_DISABLED_APPS_PREF: "apps",
  SELECTION_TOOLBAR_DISABLED_SITES_PREF: "sites",
  startSelectionToolbar: (options: unknown) => start(options),
  stopSelectionToolbar: () => stop(),
}))

import {
  readSelectionToolbarPreferences,
  restoreSelectionToolbar,
  saveSelectionToolbarExclusions,
  SelectionToolbarChangeError,
  setSelectionToolbarMode,
} from "./toolbar-lifecycle"

const RUNNING = { running: true }
const STOPPED = { running: false }
const never = new AbortController().signal

beforeEach(() => {
  prefs.clear()
  jest.clearAllMocks()
  start.mockResolvedValue(RUNNING)
  stop.mockResolvedValue(STOPPED)
})

describe("setSelectionToolbarMode", () => {
  it("starts with the saved lists and remembers the mode", async () => {
    prefs.set("apps", ["Notes"])
    prefs.set("sites", ["example.com"])
    await expect(setSelectionToolbarMode("manual")).resolves.toBe(RUNNING)
    expect(start).toHaveBeenCalledWith({
      mode: "manual",
      disabledApps: ["Notes"],
      disabledSites: ["example.com"],
    })
    await setSelectionToolbarMode("off")
    expect(await readSelectionToolbarPreferences()).toMatchObject({
      mode: "off",
      activeMode: "manual",
    })
  })

  it("keeps the saved choice off when the native stop fails", async () => {
    prefs.set("mode", "automatic")
    stop.mockRejectedValueOnce(new Error("window close timed out"))
    await expect(setSelectionToolbarMode("off")).rejects.toMatchObject({
      step: "stop",
      message: "window close timed out",
    })
    expect(prefs.get("mode")).toBe("off")
  })

  it("still stops capture when the choice cannot be saved", async () => {
    writePref.mockRejectedValueOnce(new Error("disk full"))
    await expect(setSelectionToolbarMode("off")).rejects.toMatchObject({ step: "save" })
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it("does not start when the choice cannot be saved", async () => {
    writePref.mockRejectedValueOnce("disk full")
    await expect(setSelectionToolbarMode("automatic")).rejects.toEqual(
      expect.objectContaining({ step: "save", message: "disk full" })
    )
    expect(start).not.toHaveBeenCalled()
  })

  it("keeps the saved choice on when the start fails", async () => {
    start.mockRejectedValueOnce(new Error("permission"))
    await expect(setSelectionToolbarMode("automatic")).rejects.toBeInstanceOf(
      SelectionToolbarChangeError
    )
    expect(prefs.get("mode")).toBe("automatic")
  })

  it("skips a queued change that a newer one replaced", async () => {
    let release!: (value: unknown) => void
    start.mockReturnValueOnce(new Promise((resolve) => (release = resolve)))
    const first = setSelectionToolbarMode("automatic")
    await new Promise((resolve) => setTimeout(resolve, 0))
    const replaced = setSelectionToolbarMode("manual")
    const last = setSelectionToolbarMode("off")
    release(RUNNING)
    await expect(first).resolves.toBe(RUNNING)
    await expect(replaced).resolves.toBeNull()
    await expect(last).resolves.toBe(STOPPED)
    expect(start).toHaveBeenCalledTimes(1)
    expect(prefs.get("mode")).toBe("off")
  })
})

describe("saveSelectionToolbarExclusions", () => {
  it("writes only the list it was given and re-applies both saved lists", async () => {
    prefs.set("mode", "manual")
    prefs.set("sites", ["bank.example"])
    await saveSelectionToolbarExclusions({ disabledApps: ["Notes"] })
    expect(writePref.mock.calls).toEqual([["apps", ["Notes"]]])
    expect(start).toHaveBeenCalledWith({
      mode: "manual",
      disabledApps: ["Notes"],
      disabledSites: ["bank.example"],
    })
  })

  it("saves without starting a toolbar that is off", async () => {
    await expect(
      saveSelectionToolbarExclusions({ disabledSites: ["a.example"] })
    ).resolves.toBeNull()
    expect(prefs.get("sites")).toEqual(["a.example"])
    expect(start).not.toHaveBeenCalled()
  })

  it("does not apply a list that could not be saved", async () => {
    prefs.set("mode", "automatic")
    writePref.mockRejectedValueOnce(new Error("disk full"))
    await expect(saveSelectionToolbarExclusions({ disabledApps: [] })).rejects.toMatchObject({
      step: "save",
    })
    expect(start).not.toHaveBeenCalled()
  })
})

describe("restoreSelectionToolbar", () => {
  it("starts the saved mode once the host is ready", async () => {
    prefs.set("mode", "automatic")
    prefs.set("apps", ["Notes"])
    const ready = jest.fn().mockResolvedValue(undefined)
    await expect(restoreSelectionToolbar(ready, never)).resolves.toBe(RUNNING)
    expect(ready).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledWith({
      mode: "automatic",
      disabledApps: ["Notes"],
      disabledSites: [],
    })
  })

  it("does not wait for the host when the toolbar is off", async () => {
    const ready = jest.fn()
    await expect(restoreSelectionToolbar(ready, never)).resolves.toBeNull()
    expect(ready).not.toHaveBeenCalled()
  })

  it("does not undo a choice made while it was waiting", async () => {
    prefs.set("mode", "automatic")
    let ready!: () => void
    const restored = restoreSelectionToolbar(
      () => new Promise<void>((resolve) => (ready = resolve)),
      never
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    await setSelectionToolbarMode("off")
    ready()
    await expect(restored).resolves.toBeNull()
    expect(start).not.toHaveBeenCalled()
  })

  it("does nothing after its owner unmounted", async () => {
    prefs.set("mode", "automatic")
    const controller = new AbortController()
    const restored = restoreSelectionToolbar(async () => controller.abort(), controller.signal)
    await expect(restored).resolves.toBeNull()
    expect(start).not.toHaveBeenCalled()
  })

  it("leaves the saved choice alone when the start fails", async () => {
    prefs.set("mode", "automatic")
    start.mockRejectedValueOnce(new Error("permission revoked"))
    await expect(restoreSelectionToolbar(async () => {}, never)).rejects.toMatchObject({
      step: "start",
    })
    expect(prefs.get("mode")).toBe("automatic")
    expect(writePref).not.toHaveBeenCalled()
  })
})
