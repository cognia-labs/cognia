/**
 * Helper for OCR specs that drive `lib/ocr/extract()` without depending on
 * real cloud keys or native binaries. Installs / clears the
 * `window.__cogniaE2EOcrMock` short-circuit consumed by the entry function.
 */

import { expect, type Page } from "@/tests/e2e/fixtures/test"
import type { OcrErrorCode, OcrResult } from "@cognia/ocr/types"
import { waitForTestGlobals } from "./db-reset"

export type OcrMockSpec =
  { kind: "success"; result: OcrResult } | { kind: "error"; code: OcrErrorCode; message: string }

const DEFAULT_RESULT: OcrResult = {
  providerId: "mistral-ocr",
  pages: [
    {
      pageNumber: 1,
      text: "hello e2e ocr",
      markdown: "hello e2e ocr",
    },
  ],
  combinedMarkdown: "hello e2e ocr",
  combinedText: "hello e2e ocr",
  languages: ["en"],
  durationMs: 5,
  cached: false,
}

export async function installOcrMock(
  page: Page,
  spec: OcrMockSpec = { kind: "success", result: DEFAULT_RESULT }
): Promise<void> {
  await waitForTestGlobals(page)
  await page.evaluate((s) => {
    const w = window as {
      __cogniaE2EOcrMock?: (input: unknown) => unknown
      __cogniaOcrRequests?: unknown[]
    }
    const requests = (w.__cogniaOcrRequests = [] as unknown[])
    w.__cogniaE2EOcrMock = (input) => {
      requests.push(input)
      if (s.kind === "success") return s.result
      throw Object.assign(new Error(s.message), {
        name: "OcrError",
        code: s.code,
        providerId: "mistral-ocr",
      })
    }
  }, spec)
}

export async function clearOcrMock(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as { __cogniaE2EOcrMock?: unknown; __cogniaOcrRequests?: unknown[] }
    delete w.__cogniaE2EOcrMock
    delete w.__cogniaOcrRequests
  })
}

export async function openOcrSidebar(page: Page): Promise<void> {
  const dismiss = page.getByTestId("ocr-wizard-dismiss")
  await dismiss.click()
  await expect(dismiss).toBeHidden()
  const mobile = page.getByTestId("ocr-mobile-sheet-trigger")
  if (await mobile.isVisible()) await mobile.click()
  await expect(page.getByTestId("ocr-auto-router-item").filter({ visible: true })).toBeVisible()
}

export async function probeOcr(
  page: Page,
  outcome: "success" | "missing_credentials" = "success"
): Promise<void> {
  await installOcrMock(
    page,
    outcome === "success"
      ? { kind: "success", result: DEFAULT_RESULT }
      : { kind: "error", code: outcome, message: "e2e mock denied" }
  )
  try {
    const config = page.getByTestId("ocr-config-tab")
    const probe = config.getByRole("button", { name: "Probe connection" })
    await expect(probe).toBeEnabled()
    await probe.press("Enter")
    const alert = config.getByRole("alert")
    if (outcome === "success") {
      await expect(alert).toHaveText(/^Probe OK \(\d+ ms\)$/)
      await expect(alert).not.toHaveClass(/destructive/)
    } else {
      await expect(alert).toHaveText(
        "Probe failed: Add credentials for this OCR provider in Settings → OCR."
      )
      await expect(alert).toHaveClass(/destructive/)
    }
    const requests = await page.evaluate(
      () => (window as { __cogniaOcrRequests?: unknown[] }).__cogniaOcrRequests
    )
    expect(requests).toMatchObject([
      {
        providerId: "mistral-ocr",
        useCache: false,
        source: {
          kind: "data-url",
          mimeType: "image/png",
          dataUrl: expect.stringMatching(/^data:image\/png;base64,/),
        },
      },
    ])
  } finally {
    await clearOcrMock(page)
  }
}
