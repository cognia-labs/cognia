/**
 * Decide how to attach a `@<path>.pdf` reference:
 *   - active model accepts PDF input (Claude, or any models.dev model whose
 *     `modalities.input` includes "pdf") → native base64 `document` block;
 *   - otherwise → OCR the PDF to text (Claude vision via the Node-safe runner)
 *     and fold it into the prompt as a `<file>` block.
 * Pure: fs + OCR runner injected for unit testing.
 */
import nodeFs from "node:fs"
import path from "node:path"

import type { SendContentBlock } from "@cognia/agent-config-types"
import { modelSupportsPdfInput } from "./model-modalities"
import { ocrExtractText, type OcrRunResult } from "./ocr"

export interface PdfDeps {
  isAnthropic: boolean
  provider: string
  model: string
  /** Resolves the Anthropic API key for the OCR fallback. */
  anthropicKey?: () => string | null
  /** Optional OpenAI API key for multi-provider OCR fallback. */
  openaiKey?: () => string | null
  /** Optional Google/Gemini API key for multi-provider OCR fallback. */
  geminiKey?: () => string | null
  readFileBytes?: (absPath: string) => ArrayBuffer
  isFile?: (absPath: string) => boolean
  /** Injectable OCR runner; defaults to `ocrExtractText`. */
  runOcr?: (data: ArrayBuffer, mimeType: string) => Promise<OcrRunResult>
}

export type PdfResolution =
  | { kind: "block"; block: Extract<SendContentBlock, { type: "document" }> }
  | { kind: "text"; text: string }
  | { kind: "failed"; reason?: string }

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
}

/** Maximum PDF payload size (32 MiB — matches Anthropic/provider PDF limits, P72). */
export const MAX_PDF_BYTES = 32 * 1024 * 1024

/**
 * Lightweight zero-dependency local PDF text extraction for standard text PDFs
 * (BT...ET literal string operators). Returns extracted text when meaningful
 * readable characters are found, or null for scanned/compressed PDFs so vision
 * OCR runs next.
 */
const MAX_EXTRACTED_PDF_CHARS = 512 * 1024

export function extractPdfTextLocal(data: ArrayBuffer): string | null {
  const raw = Buffer.from(data).toString("latin1")
  if (!raw.startsWith("%PDF-")) return null
  const chunks: string[] = []
  let extractedChars = 0
  const btRegex = /BT([\s\S]*?)ET/g
  let block: RegExpExecArray | null
  while ((block = btRegex.exec(raw)) !== null && extractedChars < MAX_EXTRACTED_PDF_CHARS) {
    const inner = block[1]
    const litRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|\[([^\]]*)\]\s*TJ/g
    let m: RegExpExecArray | null
    while ((m = litRegex.exec(inner)) !== null && extractedChars < MAX_EXTRACTED_PDF_CHARS) {
      if (m[1] !== undefined) {
        const piece = m[1].replace(/\\([()\\])/g, "$1").replace(/\\n/g, "\n")
        chunks.push(piece)
        extractedChars += piece.length
      } else if (m[2] !== undefined) {
        const parts: string[] = []
        const sub = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g
        let s: RegExpExecArray | null
        while ((s = sub.exec(m[2])) !== null) {
          parts.push(s[1].replace(/\\([()\\])/g, "$1"))
        }
        if (parts.length > 0) {
          const joined = parts.join("")
          chunks.push(joined)
          extractedChars += joined.length
        }
      }
    }
  }
  const text = chunks
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  return text.length >= 4 ? text : null
}

export async function resolvePdfRef(
  ref: string,
  cwd: string,
  deps: PdfDeps
): Promise<PdfResolution> {
  const readFileBytes = deps.readFileBytes ?? ((p: string) => toArrayBuffer(nodeFs.readFileSync(p)))
  const isFile =
    deps.isFile ??
    ((p: string) => {
      try {
        return nodeFs.statSync(p).isFile()
      } catch {
        return false
      }
    })

  const abs = path.isAbsolute(ref) ? ref : path.resolve(cwd, ref)
  if (!isFile(abs)) return { kind: "failed" }
  let data: ArrayBuffer
  try {
    data = readFileBytes(abs)
  } catch {
    return { kind: "failed" }
  }

  if (data.byteLength > MAX_PDF_BYTES) {
    return { kind: "failed", reason: "pdf-too-large" }
  }

  const native = deps.isAnthropic || modelSupportsPdfInput(deps.provider, deps.model)
  if (native) {
    const base64 = Buffer.from(data).toString("base64")
    return {
      kind: "block",
      block: {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: base64 },
      },
    }
  }

  // Try local offline text extraction first so non-Anthropic users without an
  // OCR vision key can still attach text-based PDFs.
  if (!deps.runOcr) {
    const localText = extractPdfTextLocal(data)
    if (localText) {
      return { kind: "text", text: `<file path="${ref}">\n${localText}\n</file>` }
    }
  }

  const runOcr =
    deps.runOcr ??
    ((d: ArrayBuffer, mime: string) =>
      ocrExtractText(d, mime, {
        anthropicKey: deps.anthropicKey ?? (() => null),
        ...(deps.openaiKey ? { openaiKey: deps.openaiKey } : {}),
        ...(deps.geminiKey ? { geminiKey: deps.geminiKey } : {}),
        preferredProvider: deps.provider,
      }))
  const ocr = await runOcr(data, "application/pdf")
  if (ocr.ok) return { kind: "text", text: `<file path="${ref}">\n${ocr.text}\n</file>` }
  return { kind: "failed", reason: ocr.reason }
}
