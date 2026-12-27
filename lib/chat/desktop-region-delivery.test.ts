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
jest.mock("./start-session", () => ({
  startNewSession: (...args: unknown[]) => startNewSessionMock(...args),
}))

const getSessionMock = jest.fn()
const deleteSessionMock = jest.fn()
jest.mock("@/lib/db/sessions", () => ({
  getSession: (...args: unknown[]) => getSessionMock(...args),
  deleteSession: (...args: unknown[]) => deleteSessionMock(...args),
}))

const addContextSelection = jest.fn()
let activeSessionId: string | null = null
jest.mock("@/stores/chat", () => ({
  useChatStore: {
    getState: () => ({
      activeSessionId,
      addContextSelection,
      setActiveSession: (id: string) => {
        activeSessionId = id
      },
    }),
  },
}))

const revealMock = jest.fn()
jest.mock("@/stores/ui", () => ({
  useUIStore: { getState: () => ({ requestConversationReveal: revealMock }) },
}))

const stageIntent = jest.fn()
jest.mock("@/stores/chat/composer-intent-store", () => ({
  useComposerIntentStore: { getState: () => ({ stage: stageIntent }) },
}))

const checkBytesMock = jest.fn()
jest.mock("./region-capture-fixture-check", () => ({
  ...jest.requireActual("./region-capture-fixture-check"),
  checkFixtureCaptureBytes: (...args: unknown[]) => checkBytesMock(...args),
}))

import { loggers } from "@cognia/logging"

import type { RegionPickerResultMeta } from "@/lib/tauri/region-picker"
import { useAccountStore } from "@/stores/account/account-store"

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
let info: jest.SpyInstance
let warn: jest.SpyInstance

beforeEach(() => {
  jest.clearAllMocks()
  info = jest.spyOn(loggers.chat, "info").mockImplementation(() => undefined)
  warn = jest.spyOn(loggers.chat, "warn").mockImplementation(() => undefined)
  activeSessionId = null
  useAccountStore.setState({ unlockedAccountId: "acct-1", accountRevision: 1, locked: false })
  getResultMock.mockResolvedValue(meta())
  takeResultMock.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
  resolveMock.mockReturnValue(undefined)
  getSessionMock.mockImplementation(async (id: string) => ({ id }))
  deleteSessionMock.mockResolvedValue(undefined)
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
    startNewSessionMock.mockResolvedValue({ id: "fresh" })
    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "queued",
      sessionId: "fresh",
    })
    expect(stageIntent).toHaveBeenCalledWith("fresh", expect.anything())
    expect(activeSessionId).toBe("fresh")
    expect(revealMock).toHaveBeenCalledWith("fresh")
    expect(navigateToChat).toHaveBeenCalledTimes(1)
  })

  // The image went to a conversation with no composer to show it, after the
  // host had already given up its only copy (ST61).
  it.each([
    ["an imported subagent transcript", { kind: "subagent" }],
    ["a conversation being handed off", { handoffLock: { ticketId: "t", state: "frozen" } }],
    ["a conversation that no longer exists", undefined],
  ])("starts a conversation rather than queueing for %s", async (_label, session) => {
    activeSessionId = "read-only"
    getSessionMock.mockResolvedValue(session)
    startNewSessionMock.mockResolvedValue({ id: "fresh" })
    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "queued",
      sessionId: "fresh",
    })
    expect(stageIntent).toHaveBeenCalledTimes(1)
    expect(stageIntent).toHaveBeenCalledWith("fresh", expect.anything())
    expect(activeSessionId).toBe("fresh")
  })

  it("leaves the result on the host when there is nowhere to put it", async () => {
    startNewSessionMock.mockRejectedValue(new Error("the host refused"))
    await expect(deliverRegionPickResult("r1", { navigateToChat })).rejects.toThrow(
      "the host refused"
    )
    expect(takeResultMock).not.toHaveBeenCalled()
  })

  it("drops the conversation it made when the result is gone after all", async () => {
    startNewSessionMock.mockResolvedValue({ id: "fresh" })
    takeResultMock.mockRejectedValue({ code: "stale" })
    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "gone",
    })
    expect(deleteSessionMock).toHaveBeenCalledWith("fresh")
    expect(activeSessionId).toBeNull()
    expect(navigateToChat).not.toHaveBeenCalled()
  })

  it("uses a composer that mounted while the result was read", async () => {
    startNewSessionMock.mockResolvedValue({ id: "fresh" })
    const acceptFiles = jest.fn(async (files: File[]) => files)
    takeResultMock.mockImplementation(async () => {
      resolveMock.mockReturnValue({ acceptFiles })
      sessionOfMock.mockReturnValue("chat-late")
      return new Uint8Array([1, 2, 3]).buffer
    })
    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "staged",
      sessionId: "chat-late",
    })
    expect(deleteSessionMock).toHaveBeenCalledWith("fresh")
    expect(stageIntent).not.toHaveBeenCalled()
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

  it("logs how long the result took to reach the draft, in numbers only", async () => {
    const capturedAt = meta().capturedAt
    resolveMock.mockReturnValue({ acceptFiles: jest.fn(async (files: File[]) => files) })
    sessionOfMock.mockReturnValue("chat-1")
    await deliverRegionPickResult("r1", { navigateToChat, now: () => capturedAt + 85 })
    expect(info).toHaveBeenCalledWith("region picker: result delivered", {
      outcome: "staged",
      confirmToDraftMs: 85,
    })

    info.mockClear()
    activeSessionId = "chat-2"
    resolveMock.mockReturnValue(undefined)
    // A host clock ahead of this one does not log a negative figure.
    await deliverRegionPickResult("r1", { navigateToChat, now: () => capturedAt - 40 })
    expect(info).toHaveBeenCalledWith("region picker: result delivered", {
      outcome: "queued",
      confirmToDraftMs: 0,
    })

    info.mockClear()
    takeResultMock.mockRejectedValue({ code: "stale" })
    await deliverRegionPickResult("r1", { navigateToChat })
    expect(info).toHaveBeenCalledWith("region picker: result delivered", { outcome: "gone" })
  })

  it("does not read the image back unless asked to (production builds)", async () => {
    activeSessionId = "chat-2"
    await deliverRegionPickResult("r1", { navigateToChat })
    expect(checkBytesMock).not.toHaveBeenCalled()
  })

  it("reads the hand-test fixture's card back and reports it, beside the delivery", async () => {
    const report = {
      verdict: "fail",
      scale: 1,
      cardX: 3,
      cardY: 4,
      mismatches: { border: 0, background: 12, barcode: 0, checker: 7, black: 0, gray: 0 },
      colorDrift: 9,
      clippedSides: ["right"],
    }
    checkBytesMock.mockResolvedValue(report)
    activeSessionId = "chat-2"
    const onFixtureReport = jest.fn()
    await deliverRegionPickResult("r1", { navigateToChat, onFixtureReport })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(checkBytesMock).toHaveBeenCalledWith(expect.any(ArrayBuffer), "image/png")
    expect(onFixtureReport).toHaveBeenCalledWith(report)
    expect(info).toHaveBeenCalledWith("region picker: fixture card", {
      verdict: "fail",
      scale: 1,
      cardX: 3,
      cardY: 4,
      mismatched: 19,
      border: 0,
      background: 12,
      barcode: 0,
      checker: 7,
      black: 0,
      gray: 0,
      colorDrift: 9,
      clipped: "right",
    })
    // The image still reached the draft.
    expect(stageIntent).toHaveBeenCalledTimes(1)
  })

  it("stays quiet for ordinary captures and when the read-back fails", async () => {
    const onFixtureReport = jest.fn()
    activeSessionId = "chat-2"
    checkBytesMock.mockResolvedValue(null)
    await deliverRegionPickResult("r1", { navigateToChat, onFixtureReport })
    checkBytesMock.mockRejectedValue(new TypeError("no decoder"))
    await expect(
      deliverRegionPickResult("r1", { navigateToChat, onFixtureReport })
    ).resolves.toMatchObject({ kind: "queued" })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onFixtureReport).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith("region picker: the fixture card could not be read", {
      error: "TypeError",
    })
  })

  it("drops the delivery without staging image or control chip if the account changes after retrieval (#02)", async () => {
    getResultMock.mockResolvedValue(meta({ element: element as never }))
    takeResultMock.mockImplementationOnce(async () => {
      useAccountStore.setState({ unlockedAccountId: "acct-2", accountRevision: 2, locked: false })
      return new Uint8Array([1, 2, 3]).buffer
    })
    const acceptFiles = jest.fn(async (files: File[]) => files)
    resolveMock.mockReturnValue({ acceptFiles })
    sessionOfMock.mockReturnValue("chat-acct-2")

    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "gone",
    })
    expect(acceptFiles).not.toHaveBeenCalled()
    expect(addContextSelection).not.toHaveBeenCalled()
    expect(stageIntent).not.toHaveBeenCalled()
  })

  it("aborts staging through beforeCommit if the account locks while attachments prepare (#02)", async () => {
    getResultMock.mockResolvedValue(meta({ element: element as never }))
    const acceptFiles = jest.fn(
      async (
        files: File[],
        options?: { beforeCommit?: () => Promise<boolean>; onStale?: () => void }
      ) => {
        useAccountStore.setState({ locked: true })
        if (options?.beforeCommit && !(await options.beforeCommit())) return []
        return files
      }
    )
    resolveMock.mockReturnValue({ acceptFiles })
    sessionOfMock.mockReturnValue("chat-1")

    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "gone",
    })
    expect(addContextSelection).not.toHaveBeenCalled()
    expect(stageIntent).not.toHaveBeenCalled()
  })

  it("re-queues the one-shot image alongside its control reference when the composer switches mid-preparation (#15)", async () => {
    getResultMock.mockResolvedValue(meta({ element: element as never }))
    const acceptFiles = jest.fn(
      async (
        _files: File[],
        options?: { beforeCommit?: () => Promise<boolean>; onStale?: () => void }
      ) => {
        options?.onStale?.()
        return []
      }
    )
    resolveMock.mockReturnValue({ acceptFiles })
    sessionOfMock.mockReturnValue("chat-original")
    activeSessionId = "chat-other"

    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "queued",
      sessionId: "chat-original",
    })
    expect(addContextSelection).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "desktopElement", referenceId: "r1" }),
      "chat-original"
    )
    expect(stageIntent).toHaveBeenCalledWith("chat-original", {
      candidateId: "region-picker:r1",
      prompt: null,
      mode: "append",
      images: [{ data: btoa(String.fromCharCode(1, 2, 3)), mimeType: "image/png" }],
    })
    expect(navigateToChat).not.toHaveBeenCalled()
  })

  it("creates a fresh session instead of misrouting into activeSessionId when a welcome composer goes stale (#15)", async () => {
    getResultMock.mockResolvedValue(meta({ element: element as never }))
    const acceptFiles = jest.fn(
      async (
        _files: File[],
        options?: { beforeCommit?: () => Promise<boolean>; onStale?: () => void }
      ) => {
        options?.onStale?.()
        return []
      }
    )
    resolveMock.mockReturnValue({ acceptFiles })
    sessionOfMock.mockReturnValue(null)
    activeSessionId = "unrelated-chat"
    startNewSessionMock.mockResolvedValueOnce({ id: "welcome-dedicated" })

    await expect(deliverRegionPickResult("r1", { navigateToChat })).resolves.toEqual({
      kind: "queued",
      sessionId: "welcome-dedicated",
    })
    expect(startNewSessionMock).toHaveBeenCalledTimes(1)
    expect(addContextSelection).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "desktopElement", referenceId: "r1" }),
      "welcome-dedicated"
    )
    expect(stageIntent).toHaveBeenCalledWith("welcome-dedicated", expect.anything())
  })

  it("uses an injected loadResult seam without invoking Tauri result commands", async () => {
    const acceptFiles = jest.fn(async (files: File[]) => files)
    resolveMock.mockReturnValue({ acceptFiles })
    sessionOfMock.mockReturnValue("chat-e2e")
    const customBytes = new Uint8Array([9, 8, 7]).buffer

    await expect(
      deliverRegionPickResult("synthetic-1", {
        navigateToChat,
        loadResult: async () => ({
          meta: meta({ resultId: "synthetic-1", byteLength: 3 }),
          bytes: customBytes,
        }),
      })
    ).resolves.toEqual({ kind: "staged", sessionId: "chat-e2e" })

    expect(getResultMock).not.toHaveBeenCalled()
    expect(takeResultMock).not.toHaveBeenCalled()
    expect(acceptFiles).toHaveBeenCalledTimes(1)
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
