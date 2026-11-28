/** @jest-environment jsdom */

const getResultMock = jest.fn()
const takeResultMock = jest.fn()
const startMock = jest.fn()
jest.mock("@/lib/tauri/region-picker", () => ({
  ...jest.requireActual("@/lib/tauri/region-picker"),
  getRegionPickerResult: (...args: unknown[]) => getResultMock(...args),
  takeRegionPickerResult: (...args: unknown[]) => takeResultMock(...args),
  startRegionPicker: (...args: unknown[]) => startMock(...args),
}))

const resolveMock = jest.fn()
const sessionOfMock = jest.fn()
jest.mock("./composer-destinations", () => ({
  resolveComposerDestination: () => resolveMock(),
  composerDestinationSession: (...args: unknown[]) => sessionOfMock(...args),
}))

const startNewSessionMock = jest.fn()
jest.mock("./start-session", () => ({ startNewSession: () => startNewSessionMock() }))

const addContextSelection = jest.fn()
let activeSessionId: string | null = null
jest.mock("@/stores/chat", () => ({
  useChatStore: {
    getState: () => ({ activeSessionId, addContextSelection }),
  },
}))

const stageIntent = jest.fn()
jest.mock("@/stores/chat/composer-intent-store", () => ({
  useComposerIntentStore: { getState: () => ({ stage: stageIntent }) },
}))

import type { RegionPickerResultMeta } from "@/lib/tauri/region-picker"

import {
  deliverRegionPickResult,
  regionCaptureFileName,
  startDesktopRegionCapture,
} from "./desktop-region-delivery"

const element = {
  platform: "macos",
  app: { pid: 42, name: "Safari" },
  window: { title: "Checkout" },
  isWindow: false,
  role: "AXButton",
  name: "Submit",
  bounds: { x: 1, y: 2, width: 3, height: 4 },
  locator: "ael1:abc",
  fingerprint: "6f131ffc4056fe1b",
  capturedAt: 5,
}

function meta(overrides: Partial<RegionPickerResultMeta> = {}): RegionPickerResultMeta {
  return {
    resultId: "r1",
    sessionId: "s1",
    source: "composer",
    mime: "image/png",
    width: 2,
    height: 2,
    byteLength: 3,
    displayId: "d1",
    rect: { x: 0, y: 0, width: 2, height: 2 },
    capturedAt: new Date(2026, 10, 28, 14, 3, 22).getTime(),
    ...overrides,
  }
}

const navigateToChat = jest.fn()

beforeEach(() => {
  jest.clearAllMocks()
  activeSessionId = null
  getResultMock.mockResolvedValue(meta())
  takeResultMock.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
  resolveMock.mockReturnValue(undefined)
})

describe("regionCaptureFileName", () => {
  it("stamps the local capture time and keeps the image type", () => {
    expect(regionCaptureFileName(meta())).toBe("screen-region-2026-11-28-14-03-22.png")
    expect(regionCaptureFileName(meta({ mime: "image/jpeg" }))).toMatch(/\.jpg$/)
  })
})

describe("deliverRegionPickResult", () => {
  it("puts the image through the composer the user means, and takes the result once", async () => {
    const acceptFiles = jest.fn(async (files: File[]) => files)
    resolveMock.mockReturnValue({ acceptFiles })
    sessionOfMock.mockReturnValue("chat-1")

    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "staged",
      sessionId: "chat-1",
    })
    expect(takeResultMock).toHaveBeenCalledTimes(1)
    const [files] = acceptFiles.mock.calls[0]!
    expect(files).toHaveLength(1)
    expect(files[0]!.name).toBe("screen-region-2026-11-28-14-03-22.png")
    expect(files[0]!.type).toBe("image/png")
    expect(files[0]!.size).toBe(3)
    expect(addContextSelection).not.toHaveBeenCalled()
    expect(navigateToChat).not.toHaveBeenCalled()
  })

  it("reports a refusal by the composer's gate", async () => {
    resolveMock.mockReturnValue({ acceptFiles: jest.fn(async () => []) })
    sessionOfMock.mockReturnValue(null)
    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "refused",
      sessionId: null,
    })
  })

  it("stages a control reference as a chip in the same draft, even if the image is refused", async () => {
    getResultMock.mockResolvedValue(meta({ element: element as never }))
    resolveMock.mockReturnValue({ acceptFiles: jest.fn(async () => []) })
    sessionOfMock.mockReturnValue("chat-1")
    await deliverRegionPickResult("r1", { navigateToChat })
    expect(addContextSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "desktopElement",
        referenceId: "r1",
        reference: element,
        title: "Submit — Safari",
      }),
      "chat-1"
    )
  })

  it("queues the image for the active conversation when no composer is mounted", async () => {
    activeSessionId = "chat-2"
    getResultMock.mockResolvedValue(meta({ element: element as never }))
    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "queued",
      sessionId: "chat-2",
    })
    expect(stageIntent).toHaveBeenCalledWith("chat-2", {
      candidateId: "region-picker:r1",
      prompt: null,
      mode: "append",
      images: [{ data: btoa(String.fromCharCode(1, 2, 3)), mimeType: "image/png" }],
    })
    expect(addContextSelection).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "desktopElement" }),
      "chat-2"
    )
    expect(navigateToChat).toHaveBeenCalledTimes(1)
    expect(startNewSessionMock).not.toHaveBeenCalled()
  })

  it("starts a conversation when there is none", async () => {
    startNewSessionMock.mockImplementation(async () => {
      activeSessionId = "fresh"
      return { id: "fresh" }
    })
    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "queued",
      sessionId: "fresh",
    })
    expect(stageIntent).toHaveBeenCalledWith("fresh", expect.anything())
  })

  it("reports a result that is already gone and stages nothing", async () => {
    takeResultMock.mockRejectedValue({ code: "stale" })
    const acceptFiles = jest.fn()
    resolveMock.mockReturnValue({ acceptFiles })
    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "gone",
    })
    expect(acceptFiles).not.toHaveBeenCalled()
    expect(stageIntent).not.toHaveBeenCalled()
  })

  it("rethrows anything else", async () => {
    getResultMock.mockRejectedValue(new Error("ipc down"))
    await expect(deliverRegionPickResult("r1", { navigateToChat })).rejects.toThrow("ipc down")
  })
})

describe("startDesktopRegionCapture", () => {
  it("steps the window aside when Cognia has focus, and not from a global shortcut", () => {
    startMock.mockResolvedValue("s1")
    const focus = jest.spyOn(document, "hasFocus")
    focus.mockReturnValue(true)
    startDesktopRegionCapture()
    expect(startMock).toHaveBeenLastCalledWith("composer")
    focus.mockReturnValue(false)
    startDesktopRegionCapture()
    expect(startMock).toHaveBeenLastCalledWith("shortcut")
    focus.mockRestore()
  })

  it("leaves a refusal to the host's end notice", async () => {
    startMock.mockRejectedValue({ code: "busy" })
    expect(() => startDesktopRegionCapture()).not.toThrow()
    await Promise.resolve()
  })
})
