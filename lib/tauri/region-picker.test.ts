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
  listenRegionPickerEnded,
  listenRegionPickerResult,
  listenRegionPickerSession,
  MAIN_COMMANDS,
  OVERLAY_COMMANDS,
  pendingRegionPickerResults,
  REGION_PICKER_ENDED_EVENT,
  REGION_PICKER_RESULT_EVENT,
  REGION_PICKER_SESSION_EVENT,
  regionPickErrorKeepsSession,
  regionPickerFollowCursor,
  regionPickerHitTest,
  regionPickerOverlayReady,
  releaseRegionPicker,
  startRegionPicker,
  takeRegionPickerResult,
} from "./region-picker"

jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))
jest.mock("@tauri-apps/api/event", () => ({ listen: jest.fn() }))

const invokeMock = jest.mocked(invoke)
const listenMock = jest.mocked(listen)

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
    ]) {
      expect(asRegionPickError({ code })).toEqual({ code })
    }
    expect(asRegionPickError({ code: "permissionRequired", permission: "screenRecording" })).toEqual(
      { code: "permissionRequired", permission: "screenRecording" }
    )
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
    const good = {
      supported: true,
      platform: "windows",
      screenRecording: "notRequired",
      accessibility: "notRequired",
      elementSnap: true,
    }
    invokeMock.mockResolvedValueOnce(good)
    await expect(getRegionPickerCapabilities()).resolves.toEqual(good)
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
      screenRecording: "notRequired",
      accessibility: "notRequired",
      elementSnap: false,
    })
    await expect(bridge.startRegionPicker("composer")).rejects.toEqual({ code: "unsupported" })
    await bridge.cancelRegionPicker("s1")
    await expect(bridge.pendingRegionPickerResults()).resolves.toEqual([])
    expect(invokeMock).not.toHaveBeenCalled()
  })
})
