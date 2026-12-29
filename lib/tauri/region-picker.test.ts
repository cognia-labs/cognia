import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"

import {
  asRegionPickError,
  cancelRegionPicker,
  cancelRegionPickerFromOverlay,
  confirmRegionPicker,
  fetchRegionPickerFrame,
  getRegionPickerCapabilities,
  getRegionPickerResult,
  getRegionPickerSession,
  listenRegionPickerCapabilities,
  listenRegionPickerEnded,
  listenRegionPickerResult,
  listenRegionPickerSession,
  MAIN_COMMANDS,
  OVERLAY_COMMANDS,
  pendingRegionPickerResults,
  pickWindowArea,
  readRegionPickerCapabilities,
  REGION_PICKER_AREA_EVENT,
  REGION_PICKER_CAPABILITIES_EVENT,
  REGION_PICKER_ENDED_EVENT,
  REGION_PICKER_RESULT_EVENT,
  REGION_PICKER_SESSION_EVENT,
  regionPickErrorKeepsSession,
  regionPickerFollowCursor,
  regionPickerHitTest,
  regionPickerOverlayReady,
  releaseRegionPicker,
  setRegionPickerPreferences,
  startRegionPicker,
  takeRegionPickerResult,
} from "./region-picker"

jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))
jest.mock("@tauri-apps/api/event", () => ({ listen: jest.fn() }))

const invokeMock = jest.mocked(invoke)
const listenMock = jest.mocked(listen)

/** A Windows desktop with both switches turned on in Settings. */
const SWITCHED_ON = {
  supported: true,
  platform: "windows",
  platformSupported: true,
  screenRecording: "notRequired",
  accessibility: "notRequired",
  elementSnap: true,
  rollout: {
    enabled: true,
    elementSnap: true,
    defaults: { enabled: false, elementSnap: false },
    preferences: { enabled: true, elementSnap: true },
  },
}

beforeEach(() => {
  invokeMock.mockReset()
  listenMock.mockReset()
})

describe("asRegionPickError", () => {
  it("recognises every code the host rejects with", () => {
    for (const code of [
      "busy",
      "unsupported",
      "targetChanged",
      "tooLarge",
      "stale",
      "noTarget",
      "selectionTooSmall",
      "forbidden",
      "disabled",
    ]) {
      expect(asRegionPickError({ code })).toEqual({ code })
    }
    expect(asRegionPickError({ code: "preferencesFailed", message: "read-only" })).toEqual({
      code: "preferencesFailed",
      message: "read-only",
    })
    expect(
      asRegionPickError({ code: "permissionRequired", permission: "screenRecording" })
    ).toEqual({ code: "permissionRequired", permission: "screenRecording" })
    expect(asRegionPickError({ code: "captureFailed", message: "boom" })).toEqual({
      code: "captureFailed",
      message: "boom",
    })
  })

  it("returns null for anything that is not one of the picker's refusals", () => {
    expect(asRegionPickError(new Error("Command not found"))).toBeNull()
    expect(asRegionPickError("busy")).toBeNull()
    expect(asRegionPickError({ code: "somethingElse" })).toBeNull()
    expect(asRegionPickError(null)).toBeNull()
  })
})

describe("regionPickErrorKeepsSession", () => {
  it("keeps the overlay up exactly for the refusals PickError::keeps_session keeps", () => {
    expect(regionPickErrorKeepsSession("targetChanged")).toBe(true)
    expect(regionPickErrorKeepsSession("tooLarge")).toBe(true)
    expect(regionPickErrorKeepsSession("noTarget")).toBe(true)
    expect(regionPickErrorKeepsSession("selectionTooSmall")).toBe(true)
    expect(regionPickErrorKeepsSession("busy")).toBe(true)
    expect(regionPickErrorKeepsSession("stale")).toBe(false)
    expect(regionPickErrorKeepsSession("captureFailed")).toBe(false)
    expect(regionPickErrorKeepsSession("permissionRequired")).toBe(false)
    expect(regionPickErrorKeepsSession("unsupported")).toBe(false)
    expect(regionPickErrorKeepsSession("forbidden")).toBe(false)
    expect(regionPickErrorKeepsSession("disabled")).toBe(false)
  })
})

describe("the overlay's command table", () => {
  it("is exactly what the overlay window is granted, and none of main's result reads", () => {
    // The Rust ACL test holds the TOML equal to this table; this pins the
    // other direction — the overlay never reaches a result.
    const overlay = Object.values(OVERLAY_COMMANDS).sort()
    expect(overlay).toEqual([
      "region_picker_cancel",
      "region_picker_confirm",
      "region_picker_follow_cursor",
      "region_picker_frame",
      "region_picker_hit_test",
      "region_picker_overlay_ready",
      "region_picker_release",
      "region_picker_session",
    ])
    expect(overlay).not.toContain(MAIN_COMMANDS.takeResult)
    expect(overlay).not.toContain(MAIN_COMMANDS.result)
    expect(overlay).not.toContain(MAIN_COMMANDS.pendingResults)
    expect(overlay).not.toContain(MAIN_COMMANDS.start)
    expect(overlay).not.toContain(MAIN_COMMANDS.setPreferences)
  })
})

describe("main window calls", () => {
  it("maps start, cancel and the result reads to their commands", async () => {
    invokeMock.mockResolvedValueOnce("s1")
    await expect(startRegionPicker("composer")).resolves.toBe("s1")
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_start", { source: "composer" })

    invokeMock.mockResolvedValueOnce(undefined)
    await cancelRegionPicker("s1")
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_cancel", { sessionId: "s1" })

    invokeMock.mockResolvedValueOnce([])
    await expect(pendingRegionPickerResults()).resolves.toEqual([])
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_pending_results")

    invokeMock.mockResolvedValueOnce({ resultId: "r1" })
    await getRegionPickerResult("r1")
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_result", { resultId: "r1" })

    const bytes = new ArrayBuffer(4)
    invokeMock.mockResolvedValueOnce(bytes)
    await expect(takeRegionPickerResult("r1")).resolves.toBe(bytes)
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_take_result", { resultId: "r1" })
  })

  it("propagates a picker refusal unchanged so the caller can read its code", async () => {
    invokeMock.mockRejectedValueOnce({ code: "permissionRequired", permission: "screenRecording" })
    await expect(startRegionPicker("shortcut")).rejects.toEqual({
      code: "permissionRequired",
      permission: "screenRecording",
    })
  })

  it("treats a failed or malformed capability read as unsupported", async () => {
    invokeMock.mockRejectedValueOnce(new Error("Command not found"))
    await expect(getRegionPickerCapabilities()).resolves.toMatchObject({ supported: false })
    invokeMock.mockResolvedValueOnce(undefined)
    await expect(getRegionPickerCapabilities()).resolves.toMatchObject({ supported: false })
    invokeMock.mockResolvedValueOnce({ supported: true, platform: "macos" })
    await expect(getRegionPickerCapabilities()).resolves.toMatchObject({ supported: false })
    // A reply from before the switches existed has no rollout: unsupported.
    invokeMock.mockResolvedValueOnce({
      supported: true,
      platform: "windows",
      screenRecording: "notRequired",
      accessibility: "notRequired",
      elementSnap: true,
    })
    await expect(getRegionPickerCapabilities()).resolves.toMatchObject({ supported: false })
    invokeMock.mockResolvedValueOnce(SWITCHED_ON)
    await expect(getRegionPickerCapabilities()).resolves.toEqual(SWITCHED_ON)
  })

  it("saves the switches and returns what is now in force", async () => {
    invokeMock.mockResolvedValueOnce(SWITCHED_ON)
    await expect(setRegionPickerPreferences({ enabled: true, elementSnap: true })).resolves.toEqual(
      SWITCHED_ON
    )
    expect(invokeMock).toHaveBeenCalledWith("region_picker_set_preferences", {
      preferences: { enabled: true, elementSnap: true },
    })
    invokeMock.mockRejectedValueOnce({ code: "preferencesFailed", message: "read-only" })
    await expect(setRegionPickerPreferences({})).rejects.toEqual({
      code: "preferencesFailed",
      message: "read-only",
    })
  })

  it("tells this window's listeners from the reply, without waiting for the broadcast", async () => {
    listenMock.mockResolvedValue(jest.fn())
    const onChange = jest.fn()
    const stop = await listenRegionPickerCapabilities(onChange)
    invokeMock.mockResolvedValueOnce(SWITCHED_ON)
    await setRegionPickerPreferences({ enabled: true, elementSnap: true })
    expect(onChange).toHaveBeenCalledWith(SWITCHED_ON)
    stop()
    invokeMock.mockResolvedValueOnce(SWITCHED_ON)
    await setRegionPickerPreferences({ enabled: true, elementSnap: true })
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it("hears the switches change and reads the payload like a capability reply", async () => {
    let handler: ((event: { payload: unknown }) => void) | undefined
    listenMock.mockImplementation(async (name, listener) => {
      if (name === REGION_PICKER_CAPABILITIES_EVENT)
        handler = listener as (event: { payload: unknown }) => void
      return jest.fn()
    })
    const onChange = jest.fn()
    await listenRegionPickerCapabilities(onChange)
    handler!({ payload: SWITCHED_ON })
    handler!({ payload: { supported: true } })
    expect(onChange).toHaveBeenNthCalledWith(1, SWITCHED_ON)
    expect(onChange).toHaveBeenNthCalledWith(2, expect.objectContaining({ supported: false }))
  })

  it("listens to the result and ended events and unwraps their payloads", async () => {
    const unlisten = jest.fn()
    const handlers: Record<string, (event: { payload: unknown }) => void> = {}
    listenMock.mockImplementation(async (name, handler) => {
      handlers[name] = handler as (event: { payload: unknown }) => void
      return unlisten
    })
    const onResult = jest.fn()
    const onEnded = jest.fn()
    await expect(listenRegionPickerResult(onResult)).resolves.toBe(unlisten)
    await listenRegionPickerEnded(onEnded)

    handlers[REGION_PICKER_RESULT_EVENT]!({ payload: { resultId: "r1", source: "composer" } })
    handlers[REGION_PICKER_ENDED_EVENT]!({
      payload: { sessionId: "s1", source: "composer", reason: "cancelled", error: null },
    })
    expect(onResult).toHaveBeenCalledWith({ resultId: "r1", source: "composer" })
    expect(onEnded).toHaveBeenCalledWith({
      sessionId: "s1",
      source: "composer",
      reason: "cancelled",
      error: null,
    })
  })
})

describe("pickWindowArea", () => {
  const pick = {
    sessionId: "s1",
    area: { x: 120, y: 60, width: 40, height: 20 },
    processId: 7,
    window: { x: 100, y: 50, width: 400, height: 300 },
  }
  const unlisten = jest.fn()
  let send: (name: string, payload: unknown) => void
  beforeEach(() => {
    unlisten.mockReset()
    const handlers = new Map<string, (event: { payload: unknown }) => void>()
    listenMock.mockImplementation(async (name, handler) => {
      handlers.set(name, handler as (event: { payload: unknown }) => void)
      return unlisten
    })
    send = (name, payload) => handlers.get(name)!({ payload })
  })
  const ended = (sessionId: string | null, reason: string) =>
    send(REGION_PICKER_ENDED_EVENT, { sessionId, source: "windowArea", reason, error: null })

  it("waits for this session's area through the end of another one", async () => {
    invokeMock.mockResolvedValueOnce("s1")
    const picked = pickWindowArea()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_start", { source: "windowArea" })
    ended("s0", "cancelled")
    ended("s1", "completed")
    send(REGION_PICKER_AREA_EVENT, { ...pick, sessionId: "s0" })
    send(REGION_PICKER_AREA_EVENT, pick)
    await expect(picked).resolves.toEqual(pick)
    expect(unlisten).toHaveBeenCalledTimes(2)
  })

  it("hears an area that came before the start answered", async () => {
    invokeMock.mockImplementationOnce(async () => {
      send(REGION_PICKER_AREA_EVENT, pick)
      return "s1"
    })
    await expect(pickWindowArea()).resolves.toEqual(pick)
  })

  it.each(["cancelled", "failed", "focusLost"])("has no area when it is %s", async (reason) => {
    invokeMock.mockImplementationOnce(async () => {
      ended("s1", reason)
      return "s1"
    })
    await expect(pickWindowArea()).resolves.toBeNull()
  })

  it("has no area when the picker refuses to open", async () => {
    invokeMock.mockRejectedValueOnce({ code: "disabled" })
    await expect(pickWindowArea()).resolves.toBeNull()
    expect(unlisten).toHaveBeenCalledTimes(2)
  })
})

describe("overlay calls", () => {
  it("maps each overlay wrapper to its command and argument names", async () => {
    invokeMock.mockResolvedValue(undefined)

    await getRegionPickerSession()
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_session")

    await fetchRegionPickerFrame("s1", 2)
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_frame", {
      sessionId: "s1",
      displayGeneration: 2,
    })

    await regionPickerOverlayReady("s1", 2)
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_overlay_ready", {
      sessionId: "s1",
      displayGeneration: 2,
    })

    await regionPickerHitTest("s1", 2, 7, { x: 10.5, y: 20 })
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_hit_test", {
      sessionId: "s1",
      displayGeneration: 2,
      seq: 7,
      x: 10.5,
      y: 20,
    })

    await regionPickerFollowCursor("s1")
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_follow_cursor", { sessionId: "s1" })

    const request = {
      sessionId: "s1",
      displayGeneration: 2,
      action: "image" as const,
      rect: { x: 1, y: 2, width: 30, height: 40 },
    }
    await confirmRegionPicker(request)
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_confirm", { request })

    await cancelRegionPickerFromOverlay("s1")
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_cancel", { sessionId: "s1" })

    await releaseRegionPicker("s1")
    expect(invokeMock).toHaveBeenLastCalledWith("region_picker_release", { sessionId: "s1" })
  })

  it("listens to the session event", async () => {
    let handler: ((event: { payload: unknown }) => void) | undefined
    listenMock.mockImplementation(async (name, h) => {
      expect(name).toBe(REGION_PICKER_SESSION_EVENT)
      handler = h as (event: { payload: unknown }) => void
      return () => {}
    })
    const onSession = jest.fn()
    await listenRegionPickerSession(onSession)
    handler!({ payload: { sessionId: "s1" } })
    expect(onSession).toHaveBeenCalledWith({ sessionId: "s1" })
  })
})

describe("readRegionPickerCapabilities", () => {
  it("never shows more than the platform has, whatever the reply claims", () => {
    const claimed = readRegionPickerCapabilities({
      ...SWITCHED_ON,
      platform: "linux",
      platformSupported: false,
    })
    expect(claimed.supported).toBe(false)
    expect(claimed.elementSnap).toBe(false)
  })

  it("keeps the switch state for Settings when the picker is off", () => {
    const off = readRegionPickerCapabilities({
      ...SWITCHED_ON,
      supported: false,
      elementSnap: false,
      rollout: {
        enabled: false,
        elementSnap: false,
        defaults: { enabled: false, elementSnap: false },
        preferences: {},
      },
    })
    expect(off).toMatchObject({ supported: false, platformSupported: true })
    expect(off.rollout).toEqual({
      enabled: false,
      elementSnap: false,
      defaults: { enabled: false, elementSnap: false },
      preferences: {},
    })
  })

  it("refuses a malformed switch state", () => {
    for (const rollout of [
      undefined,
      { enabled: true },
      { enabled: true, elementSnap: true, defaults: {}, preferences: {} },
      {
        enabled: true,
        elementSnap: true,
        defaults: { enabled: false, elementSnap: false },
        preferences: { enabled: "yes" },
      },
    ]) {
      expect(readRegionPickerCapabilities({ ...SWITCHED_ON, rollout }).supported).toBe(false)
    }
  })
})

describe("off Tauri", () => {
  beforeEach(() => {
    jest.resetModules()
    jest.doMock("@/lib/tauri", () => ({ isTauri: () => false }))
  })

  afterEach(() => {
    jest.dontMock("@/lib/tauri")
    jest.resetModules()
  })

  it("is dormant: unsupported capabilities, refused start, nothing invoked", async () => {
    const bridge = await import("./region-picker")
    await expect(bridge.getRegionPickerCapabilities()).resolves.toEqual({
      supported: false,
      platform: "web",
      platformSupported: false,
      screenRecording: "notRequired",
      accessibility: "notRequired",
      elementSnap: false,
      rollout: {
        enabled: false,
        elementSnap: false,
        defaults: { enabled: false, elementSnap: false },
        preferences: {},
      },
    })
    const unlisten = await bridge.listenRegionPickerCapabilities(() => {})
    unlisten()
    expect(listenMock).not.toHaveBeenCalled()
    await expect(bridge.startRegionPicker("composer")).rejects.toEqual({ code: "unsupported" })
    await bridge.cancelRegionPicker("s1")
    await expect(bridge.pendingRegionPickerResults()).resolves.toEqual([])
    expect(invokeMock).not.toHaveBeenCalled()
  })
})
