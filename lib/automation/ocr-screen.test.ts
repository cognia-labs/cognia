const screenshotMock = jest.fn()
const extractMock = jest.fn()
jest.mock("./client", () => ({
  desktop: { screenshot: (...a: unknown[]) => screenshotMock(...a) },
}))
let mockOcrPort: { extract: (...a: unknown[]) => unknown } | null = null
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async (id: string) => (id === "ocr" ? mockOcrPort : null),
}))

import { OcrError } from "@cognia/ocr/errors"
import { extractWithOcrPort, ocrScreen, ocrScreenWith, type OcrScreenDeps } from "./ocr-screen"
import type { OcrResult } from "@cognia/plugin-contract/types/ocr/index"

function ocrResult(text: string): OcrResult {
  return {
    providerId: "windows-media-ocr",
    pages: [{ pageNumber: 1, markdown: text, text }],
    combinedMarkdown: text,
    combinedText: text,
    languages: ["en"],
    durationMs: 1,
    cached: false,
  }
}

function deps(over: Partial<OcrScreenDeps> = {}): OcrScreenDeps {
  return {
    screenshot: jest.fn(async () => ({ bytes: "QUJD", format: "png" as const })),
    extract: jest.fn(async () => ocrResult("SCREEN TEXT")),
    ...over,
  }
}

describe("ocrScreenWith", () => {
  it("drops the captured frame if the caller cancelled during capture", async () => {
    const controller = new AbortController()
    const d = deps({
      screenshot: jest.fn(async () => {
        controller.abort()
        return { bytes: "AAAA", format: "png" as const }
      }),
    })
    await expect(ocrScreenWith(d, { signal: controller.signal })).rejects.toMatchObject({
      code: "aborted",
    })
    expect(d.extract).not.toHaveBeenCalled()
  })

  it("captures then OCRs the screen as a png data-url", async () => {
    const extract = jest.fn(async () => ocrResult("HELLO SCREEN"))
    const screenshot = jest.fn(async () => ({ bytes: "QUJD", format: "png" as const }))
    const out = await ocrScreenWith(deps({ extract, screenshot }), { languages: ["en", "zh"] })
    expect(out.combinedText).toBe("HELLO SCREEN")
    expect(screenshot).toHaveBeenCalledWith({}, { surface: "computerUse" })
    expect(extract).toHaveBeenCalledWith({
      source: { kind: "data-url", dataUrl: "data:image/png;base64,QUJD", mimeType: "image/png" },
      languages: ["en", "zh"],
    })
  })

  it("maps the jpeg screenshot format to image/jpeg", async () => {
    const extract = jest.fn(async () => ocrResult("X"))
    await ocrScreenWith(
      deps({ extract, screenshot: jest.fn(async () => ({ bytes: "ZZ", format: "jpeg" as const })) })
    )
    expect(extract).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ mimeType: "image/jpeg" }),
      })
    )
  })

  it("passes through a custom screenshot opts + ctx", async () => {
    const screenshot = jest.fn(async () => ({ bytes: "QUJD", format: "png" as const }))
    await ocrScreenWith(deps({ screenshot }), {
      opts: { region: { x: 0, y: 0, width: 10, height: 10 } } as never,
      ctx: { surface: "plugin", pluginId: "cognia-ocr" },
    })
    expect(screenshot).toHaveBeenCalledWith(
      { region: { x: 0, y: 0, width: 10, height: 10 } },
      { surface: "plugin", pluginId: "cognia-ocr" }
    )
  })

  it("wraps capture failures in a descriptive OcrError", async () => {
    const screenshot = jest.fn(async () => {
      throw new Error("UNSUPPORTED_PLATFORM")
    })
    await expect(ocrScreenWith(deps({ screenshot }))).rejects.toMatchObject({
      name: "OcrError",
      code: "invalid_input",
      providerId: "ocr-screen",
      message: expect.stringContaining("screen OCR failed at capture: UNSUPPORTED_PLATFORM"),
    })
  })

  it("wraps extraction failures in a descriptive OcrError", async () => {
    const extract = jest.fn(async () => {
      throw new Error("provider exploded")
    })
    await expect(ocrScreenWith(deps({ extract }))).rejects.toMatchObject({
      name: "OcrError",
      code: "provider_failed",
      message: expect.stringContaining("screen OCR failed at extract: provider exploded"),
    })
  })

  it("passes typed OcrErrors through unchanged", async () => {
    const typed = new OcrError("missing_credentials", "mistral-ocr", "no key configured")
    const extract = jest.fn(async () => {
      throw typed
    })
    await expect(ocrScreenWith(deps({ extract }))).rejects.toBe(typed)
  })
})

describe("ocrScreen (production entry)", () => {
  beforeEach(() => {
    mockOcrPort = { extract: (...a: unknown[]) => extractMock(...a) }
    screenshotMock.mockReset().mockResolvedValue({ bytes: "QUJD", format: "png" })
    extractMock.mockReset().mockResolvedValue(ocrResult("PROD SCREEN"))
  })

  it("composes the real screenshot client + extract pipeline", async () => {
    const out = await ocrScreen({ languages: ["en"] })
    expect(out.combinedText).toBe("PROD SCREEN")
    expect(screenshotMock).toHaveBeenCalledWith({}, { surface: "computerUse" })
    expect(extractMock).toHaveBeenCalledTimes(1)
  })
})

describe("extractWithOcrPort", () => {
  it("extracts through the ocr port with the host's default deps", async () => {
    extractMock.mockReset().mockResolvedValue(ocrResult("PORT"))
    mockOcrPort = { extract: (...a: unknown[]) => extractMock(...a) }
    const input = {
      source: { kind: "data-url" as const, dataUrl: "data:,", mimeType: "image/png" },
    }
    await expect(extractWithOcrPort(input)).resolves.toMatchObject({ combinedText: "PORT" })
    expect(extractMock).toHaveBeenCalledWith(input)
  })

  it("fails with a typed unsupported_shell error where no module provides OCR", async () => {
    mockOcrPort = null
    const input = {
      source: { kind: "data-url" as const, dataUrl: "data:,", mimeType: "image/png" },
    }
    await expect(extractWithOcrPort(input)).rejects.toMatchObject({
      name: "OcrError",
      code: "unsupported_shell",
    })
  })
})
