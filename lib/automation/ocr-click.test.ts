jest.mock("./client", () => ({
  desktop: { screenshot: jest.fn(), zoom: jest.fn(), performAction: jest.fn() },
}))
const mockExtract = jest.fn()
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async (id: string) =>
    id === "ocr" ? { extract: (...a: unknown[]) => mockExtract(...a) } : null,
}))

import {
  blocksToScreenMatches,
  rankMatches,
  findScreenTextWith,
  clickScreenTextWith,
  findScreenText,
  clickScreenText,
  type OcrClickDeps,
  type ScreenTextMatch,
} from "./ocr-click"
import { desktop } from "./client"
import { OcrError } from "@cognia/ocr/errors"
import {
  clearComputerUsePipState,
  getComputerUsePipSnapshot,
  beginComputerUsePipRun,
  getComputerUsePipCaptureSuppressed,
} from "./computer-use-pip"
import type { Screenshot } from "./types"
import type { OcrResult } from "@cognia/plugin-contract/types/ocr/index"

const mockedScreenshot = desktop.screenshot as jest.Mock
const mockedZoom = desktop.zoom as jest.Mock
const mockedPerformAction = desktop.performAction as jest.Mock
const mockedExtract = mockExtract

function shot(over: Partial<Screenshot> = {}): Screenshot {
  return { bytes: "AAAA", width: 1920, height: 1080, capturedAt: 0, format: "png", ...over }
}

function ocrResult(
  blocks: OcrResult["pages"][number]["blocks"],
  page: Partial<OcrResult["pages"][number]> = {}
): OcrResult {
  return {
    providerId: "tesseract",
    pages: [{ pageNumber: 1, markdown: "", text: "", blocks, ...page }],
    combinedMarkdown: "",
    combinedText: "",
    languages: ["en"],
    durationMs: 1,
    cached: false,
  }
}

describe("blocksToScreenMatches", () => {
  it("maps bbox to its center at scale 1", () => {
    const r = ocrResult([{ text: "Save", bbox: { x: 100, y: 200, width: 40, height: 20 } }])
    const out = blocksToScreenMatches(r, shot())
    expect(out[0].center).toEqual({ x: 120, y: 210 })
    expect(out[0].text).toBe("Save")
  })

  it("scales up when the Rust screenshot was downscaled", () => {
    // Captured at 960×540 but the real screen is 1920×1080 (sourceWidth/Height).
    const r = ocrResult([{ text: "X", bbox: { x: 100, y: 100, width: 20, height: 20 } }], {
      width: 960,
      height: 540,
    })
    const out = blocksToScreenMatches(
      r,
      shot({ width: 960, height: 540, sourceWidth: 1920, sourceHeight: 1080 })
    )
    // factor = sourceWidth / pageWidth = 1920/960 = 2
    expect(out[0].center).toEqual({ x: 220, y: 220 })
  })

  it("skips blocks without geometry and returns [] for an empty result", () => {
    expect(blocksToScreenMatches(ocrResult([{ text: "no bbox" }]), shot())).toEqual([])
    expect(blocksToScreenMatches(ocrResult(undefined), shot())).toEqual([])
  })
})

describe("rankMatches", () => {
  const mk = (text: string, conf?: number, y = 0): ScreenTextMatch => ({
    text,
    bbox: { x: 0, y, width: 10, height: 10 },
    center: { x: 5, y: y + 5 },
    confidence: conf,
  })

  it("ranks exact > prefix > substring and drops non-matches", () => {
    // "Submit Now" is a prefix match; "Click Submit" only a substring; "Cancel"
    // doesn't match at all and is dropped.
    const ranked = rankMatches(
      [mk("Click Submit"), mk("Submit"), mk("Submit Now"), mk("Cancel")],
      "submit"
    )
    expect(ranked.map((m) => m.text)).toEqual(["Submit", "Submit Now", "Click Submit"])
  })

  it("keeps equal texts in reading order, however sure the OCR is of each", () => {
    const ranked = rankMatches([mk("OK", 0.9, 200), mk("OK", 0.5, 100)], "ok")
    expect(ranked.map((match) => match.center.y)).toEqual([105, 205])
  })
})

/** What the desktop answers for ordinary input: it went out, its effect is not known. */
const sent = {
  status: "unknown",
  delivery: { disposition: "deliveredUnverified", replayAllowed: false },
} as Awaited<ReturnType<NonNullable<OcrClickDeps["performAction"]>>>

const appState = {
  sessionId: "app",
  lineageId: "line",
  revision: 7,
  turnToken: "single-use",
  surface: { pixelWidth: 800, pixelHeight: 600 },
}

const appFrame = {
  ...appState,
  surface: {
    ...appState.surface,
    windowId: 1,
    displayId: "main",
    logicalBounds: { x: 0, y: 0, width: 800, height: 600 },
    scaleFactor: 2,
    coordinateSpace: "screenshotPixels" as const,
  },
  screenshot: shot({ width: 800, height: 600 }),
  region: { x: 0, y: 0, width: 800, height: 600 },
  scale: 1,
}

function deps(over: Partial<OcrClickDeps> = {}): OcrClickDeps {
  return {
    screenshot: jest.fn(async () => shot()),
    extract: jest.fn(async () =>
      ocrResult([{ text: "Submit", bbox: { x: 10, y: 20, width: 40, height: 10 } }])
    ),
    zoom: jest.fn(async () => appFrame),
    performAction: jest.fn(async () => sent),
    ...over,
  }
}

describe("findScreenTextWith", () => {
  it("captures, OCRs, and returns ranked matches for a query", async () => {
    const d = deps()
    const res = await findScreenTextWith(d, { query: "submit" })
    expect(res.ok).toBe(true)
    expect(res.matches[0].center).toEqual({ x: 30, y: 25 })
    expect(res.capture).toEqual({ width: 1920, height: 1080, coordinateSpace: "desktop" })
    expect(d.screenshot).toHaveBeenCalled()
  })

  it("throws a typed OcrError when the provider returns no geometry", async () => {
    const d = deps({ extract: jest.fn(async () => ocrResult([{ text: "no bbox" }])) })
    await expect(findScreenTextWith(d, { query: "x" })).rejects.toBeInstanceOf(OcrError)
  })
})

describe("clickScreenTextWith", () => {
  const block = (text: string, x = 0, y = 0, width = 40, height = 10, confidence?: number) => ({
    text,
    bbox: { x, y, width, height },
    confidence,
  })
  const reading = (...blocks: ReturnType<typeof block>[]) =>
    deps({ extract: jest.fn(async () => ocrResult(blocks)) })
  const clickedPoint = (d: OcrClickDeps) => {
    const request = jest.mocked(d.performAction!).mock.calls.at(-1)?.[0]
    return request?.target?.kind === "pixel" ? request.target.target.point : undefined
  }

  it("does not click when cancellation arrives during OCR", async () => {
    const controller = new AbortController()
    const d = deps({
      extract: jest.fn(async () => {
        controller.abort()
        return ocrResult([block("Submit")])
      }),
    })
    await expect(
      clickScreenTextWith(d, { state: appState, query: "Submit", signal: controller.signal })
    ).rejects.toMatchObject({ code: "aborted" })
    expect(d.performAction).not.toHaveBeenCalled()
  })

  it("clicks the one block that reads the text and says the click went out", async () => {
    const d = reading(block("Submit", 10, 20))
    const { signal } = new AbortController()
    const result = await clickScreenTextWith(d, { state: appState, query: " submit ", signal })
    expect(result).toMatchObject({ clicked: { text: "Submit" }, outcome: "sent" })
    expect(d.performAction).toHaveBeenCalledWith(
      expect.objectContaining({ turnToken: "single-use", strategy: "pixel" }),
      { surface: "computerUse", clickX: 30, clickY: 25 },
      signal
    )
    expect(clickedPoint(d)).toEqual({ x: 30, y: 25 })
  })

  it.each(["", "  ", "\n\t"])("refuses the blank target %j before looking", async (query) => {
    const d = reading(block("Delete"), block("Save"))
    await expect(clickScreenTextWith(d, { state: appState, query })).rejects.toMatchObject({
      code: "invalid_input",
    })
    expect(d.zoom).not.toHaveBeenCalled()
    expect(d.performAction).not.toHaveBeenCalled()
  })

  it.each([
    ["the opposite", "Send", block("Don't Send")],
    ["a longer label", "Save", block("Save As…")],
    ["one word of a row", "Delete", block("Keep | Cancel | Delete", 0, 20, 96)],
  ])("does not click a block that only contains the text (%s)", async (_, query, found) => {
    const d = reading(found)
    const click = clickScreenTextWith(d, { state: appState, query, occurrence: 1 })
    await expect(click).rejects.toMatchObject({ code: "invalid_input" })
    await expect(click).rejects.toThrow(JSON.stringify(found.text))
    expect(d.performAction).not.toHaveBeenCalled()
  })

  it("takes the exact block although others contain the text too", async () => {
    const d = reading(block("Don't Send", 0, 0), block("Send", 100, 50))
    await clickScreenTextWith(d, { state: appState, query: "Send" })
    expect(clickedPoint(d)).toEqual({ x: 120, y: 55 })
  })

  it("asks which of several equal blocks is meant, then counts them in reading order", async () => {
    const d = reading(block("Open", 0, 100, 40, 10, 0.99), block("Open", 0, 0, 40, 10, 0.4))
    await expect(clickScreenTextWith(d, { state: appState, query: "Open" })).rejects.toThrow(
      '"Open" at (20, 5), "Open" at (20, 105)'
    )
    expect(d.performAction).not.toHaveBeenCalled()
    await clickScreenTextWith(d, { state: appState, query: "Open", occurrence: 2 })
    expect(clickedPoint(d)).toEqual({ x: 20, y: 105 })
    await expect(
      clickScreenTextWith(d, { state: appState, query: "Open", occurrence: 3 })
    ).rejects.toThrow("no match #3")
    expect(d.performAction).toHaveBeenCalledTimes(1)
  })

  it("ignores blocks outside the frame unless one of them is the target", async () => {
    const edge = block("|", 799, 0, 1)
    const outside = block("Ghost", 900, 10)
    const d = reading(edge, outside, block("Save", 100, 50))
    await clickScreenTextWith(d, { state: appState, query: "Save" })
    expect(clickedPoint(d)).toEqual({ x: 120, y: 55 })
    const listed = await findScreenTextWith(d, { state: appState })
    expect(listed.matches.map((match) => match.text)).toEqual(["|", "Save"])
    expect(listed.matches[0].center.x).toBe(799)
    await expect(clickScreenTextWith(d, { state: appState, query: "Ghost" })).rejects.toThrow(
      "outside the app frame"
    )
    expect(d.performAction).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["refused", "notDelivered", "desktop_action_not_sent"],
    ["unknown", "deliveryUncertain", "desktop_action_uncertain"],
  ])("keeps %s with %s apart from an OCR failure", async (status, disposition, code) => {
    const d = {
      ...reading(block("Submit")),
      performAction: jest.fn(async () => ({ status, delivery: { disposition } }) as typeof sent),
    }
    await expect(
      clickScreenTextWith(d, { state: appState, query: "Submit" })
    ).rejects.toMatchObject({ code, retryable: false, result: { status } })
    expect(d.performAction).toHaveBeenCalledTimes(1)
  })

  it("throws when no block matches", async () => {
    const d = reading(block("Submit"))
    await expect(
      clickScreenTextWith(d, { state: appState, query: "missing" })
    ).rejects.toBeInstanceOf(OcrError)
    expect(d.performAction).not.toHaveBeenCalled()
  })
})

describe("production entries (findScreenText / clickScreenText)", () => {
  it("keeps JPEG format and ignores an OCR frame completed after its run ended", async () => {
    mockedScreenshot.mockResolvedValueOnce(shot({ bytes: "JPEG", format: "jpeg", capturedAt: 10 }))
    await findScreenText({ query: "login", ctx: { surface: "computerUse", sessionKey: "jpeg" } })
    expect(getComputerUsePipSnapshot("jpeg").frame?.src).toBe("data:image/jpeg;base64,JPEG")
    beginComputerUsePipRun("jpeg", 1)
    mockedScreenshot.mockImplementationOnce(async () => {
      beginComputerUsePipRun("jpeg", 2)
      return shot({ bytes: "LATE", capturedAt: 100 })
    })
    await findScreenText({ query: "login", ctx: { surface: "computerUse", sessionKey: "jpeg" } })
    expect(getComputerUsePipSnapshot("jpeg")).toMatchObject({
      runId: 2,
      frame: null,
      action: null,
      captureSuppressed: false,
    })
  })
  beforeEach(() => {
    mockedScreenshot.mockReset().mockResolvedValue(shot())
    mockedZoom.mockReset().mockResolvedValue(appFrame)
    mockedPerformAction.mockReset().mockResolvedValue(sent)
    mockedExtract
      .mockReset()
      .mockResolvedValue(
        ocrResult([{ text: "Login", bbox: { x: 10, y: 10, width: 60, height: 20 } }])
      )
  })

  afterEach(() => {
    clearComputerUsePipState()
  })

  it("findScreenText wires the gated screenshot + OCR pipeline", async () => {
    const res = await findScreenText({ query: "login" })
    expect(mockedScreenshot).toHaveBeenCalled()
    expect(res.matches[0].center).toEqual({ x: 40, y: 20 })
  })

  it("publishes capture-safe find_text activity and its frame to the chat PiP", async () => {
    mockedScreenshot.mockImplementationOnce(async () => {
      expect(getComputerUsePipCaptureSuppressed()).toBe(true)
      return shot({ bytes: "OCR_FRAME", width: 1280, height: 800 })
    })

    await findScreenText({
      query: "login",
      ctx: { surface: "computerUse", sessionKey: "session-1" },
    })
    expect(getComputerUsePipCaptureSuppressed()).toBe(false)

    expect(getComputerUsePipSnapshot("session-1")).toMatchObject({
      action: "find_text",
      phase: "complete",
      captureSuppressed: false,
      frame: {
        src: "data:image/png;base64,OCR_FRAME",
        width: 1280,
        height: 800,
      },
    })
  })

  it("publishes click_text completion for a session-aware OCR click", async () => {
    await clickScreenText({
      state: appState,
      query: "login",
      ctx: { surface: "computerUse", sessionKey: "session-1" },
    })

    expect(mockedScreenshot).not.toHaveBeenCalled()
    expect(mockedPerformAction).toHaveBeenCalledTimes(1)
    expect(getComputerUsePipSnapshot("session-1")).toMatchObject({
      action: "click_text",
      phase: "complete",
      captureSuppressed: false,
    })
  })

  it.each([
    ["find_text", () => findScreenText({ query: "login", ctx: sessionContext() })],
    [
      "click_text",
      () => clickScreenText({ state: appState, query: "login", ctx: sessionContext() }),
    ],
  ] as const)("releases suppression and surfaces %s capture failures", async (action, invoke) => {
    mockedScreenshot.mockRejectedValueOnce(new Error("capture denied"))
    mockedZoom.mockRejectedValueOnce(new Error("capture denied"))

    await expect(invoke()).rejects.toThrow("capture denied")
    expect(getComputerUsePipSnapshot("session-1")).toMatchObject({
      action,
      phase: "error",
      error: "capture denied",
      captureSuppressed: false,
    })
  })
})

function sessionContext() {
  return { surface: "computerUse" as const, sessionKey: "session-1" }
}

describe("revision-bound app OCR", () => {
  const state = appState
  const zoomed = { ...appFrame, screenshot: shot({ width: 1600, height: 1200 }), scale: 2 }
  it("reads the host-held frame and maps OCR pixels back to the shown app frame", async () => {
    const d = deps({ zoom: jest.fn(async () => zoomed) })
    const { signal } = new AbortController()
    const found = await findScreenTextWith(d, { state, query: "Submit", signal })
    expect(d.screenshot).not.toHaveBeenCalled()
    expect(d.zoom).toHaveBeenCalledWith(
      state,
      { x: 0, y: 0, width: 800, height: 600 },
      { surface: "computerUse" },
      signal
    )
    expect(found.matches[0].center).toEqual({ x: 15, y: 12 })
    expect(found.capture.coordinateSpace).toBe("screenshotPixels")
  })
  it("delivers through the canonical revision/token gate and preserves button/count", async () => {
    const performAction = jest.fn(async () => sent)
    const d = deps({ zoom: jest.fn(async () => zoomed), performAction })
    await clickScreenTextWith(d, { state, query: "Submit", button: "right", doubleClick: true })
    expect(d.screenshot).not.toHaveBeenCalled()
    expect(performAction).toHaveBeenCalledWith(
      expect.objectContaining({
        turnToken: "single-use",
        strategy: "pixel",
        action: { kind: "click", button: "right", count: 2 },
        target: {
          kind: "pixel",
          target: {
            sessionId: "app",
            lineageId: "line",
            revision: 7,
            point: { x: 15, y: 12 },
            screenshotWidth: 800,
            screenshotHeight: 600,
          },
        },
      }),
      { surface: "computerUse", clickX: 15, clickY: 12 },
      undefined
    )
  })
  it("tells the policy the point the host will click, also left of the main screen", async () => {
    const small = { ...state, surface: { pixelWidth: 1280, pixelHeight: 800 } }
    const zoom = {
      ...zoomed,
      surface: {
        ...zoomed.surface,
        ...small.surface,
        logicalBounds: { x: -1920, y: 0, width: 1920, height: 1200 },
      },
      screenshot: shot({ width: 1280, height: 800 }),
      region: { x: 0, y: 0, width: 1280, height: 800 },
      scale: 1,
    }
    const performAction = jest.fn(async () => sent)
    const d = deps({
      zoom: jest.fn(async () => zoom),
      performAction,
      extract: jest.fn(async () =>
        ocrResult([{ text: "X", bbox: { x: 0, y: 0, width: 2, height: 2 } }])
      ),
    })
    await clickScreenTextWith(d, { state: small, query: "X" })
    expect(performAction).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.objectContaining({
          target: expect.objectContaining({ point: { x: 1, y: 1 } }),
        }),
      }),
      expect.objectContaining({ clickX: -1918, clickY: 2 }),
      undefined
    )
    const missing = deps({ zoom: jest.fn(async () => ({ ...zoomed, surface: undefined })) })
    await expect(findScreenTextWith(missing, { state })).rejects.toThrow(/geometry is missing/)
    expect(missing.screenshot).not.toHaveBeenCalled()
  })

  it("never falls back to a monitor after a stale frame or canonical action refusal", async () => {
    const d = deps({ zoom: jest.fn(async () => ({ ...zoomed, revision: 6 })) })
    await expect(findScreenTextWith(d, { state })).rejects.toThrow(/does not match/)
    expect(d.screenshot).not.toHaveBeenCalled()
    const refused = deps({
      zoom: jest.fn(async () => zoomed),
      performAction: jest.fn(async () => {
        throw new Error("stale revision")
      }),
    })
    await expect(clickScreenTextWith(refused, { state, query: "Submit" })).rejects.toThrow(
      "stale revision"
    )
    expect(refused.screenshot).not.toHaveBeenCalled()
  })
})
