/**
 * What a teammate's own tools show of the UI it changed.
 *
 * The evidence gate asks a UI task for a picture of the result. The only
 * pictures a local turn has are the ones its browser and screenshot tools
 * return, in whatever shape the runtime hands them on: an MCP or Anthropic
 * image block, a Codex `inputImage`, a data URL in a plain object.
 */

import type { CaptureStreamEvent } from "@/lib/ai/agent/execution/capture-types"

type ToolResultEvent = Extract<CaptureStreamEvent, { type: "tool-result" }>

/** Tools that look at or drive a running UI. */
const UI_TOOL =
  /(?:^|_)(?:browser_\w+|terminal_browser_\w+|preview_\w+|take_screenshot|computer|computer_use)$/i

/** Decoded size past which a picture is not kept. */
export const VISUAL_EVIDENCE_MAX_BYTES = 8 * 1024 * 1024

const DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,([a-z0-9+/=\s]+)$/i
const MAX_DEPTH = 6

export interface VisualEvidence {
  mimeType: string
  content: Uint8Array
}

/** The ones among them that write what they produce to a file. */
const UI_FILE_TOOL = /browser_(?:download|pdf|recordings)$/i

/** A call that shows the UI and leaves the workspace as it was. */
export function isUiInspectionTool(toolName: string): boolean {
  return UI_TOOL.test(toolName) && !UI_FILE_TOOL.test(toolName)
}

function isCapture(event: ToolResultEvent): boolean {
  if (/screenshot/i.test(event.toolName)) return true
  return isUiInspectionTool(event.toolName) && event.input?.action === "screenshot"
}

/** Signature bytes, not the declared type: a page of text called a PNG is no picture. */
function imageTypeOf(bytes: Uint8Array): string | undefined {
  const starts = (offset: number, signature: readonly number[]) =>
    signature.every((byte, index) => bytes[offset + index] === byte)
  if (starts(0, [0x89, 0x50, 0x4e, 0x47])) return "image/png"
  if (starts(0, [0xff, 0xd8, 0xff])) return "image/jpeg"
  if (starts(0, [0x52, 0x49, 0x46, 0x46]) && starts(8, [0x57, 0x45, 0x42, 0x50])) {
    return "image/webp"
  }
  return undefined
}

function decode(base64: string): VisualEvidence | undefined {
  if (base64.length > (VISUAL_EVIDENCE_MAX_BYTES * 4) / 3 + 4) return undefined
  try {
    const content = Uint8Array.from(atob(base64.replace(/\s/g, "")), (char) => char.charCodeAt(0))
    const mimeType = imageTypeOf(content)
    return mimeType ? { mimeType, content } : undefined
  } catch {
    return undefined
  }
}

function findImage(value: unknown, depth: number): VisualEvidence | undefined {
  if (depth > MAX_DEPTH) return undefined
  if (typeof value === "string") {
    const match = DATA_URL.exec(value)
    if (match) return decode(match[2]!)
    // Some runtimes hand an MCP result on as its JSON text.
    if (!/^\s*[[{]/.test(value)) return undefined
    try {
      return findImage(JSON.parse(value), depth + 1)
    } catch {
      return undefined
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findImage(item, depth + 1)
      if (found) return found
    }
    return undefined
  }
  if (!value || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  const declared = record.mimeType ?? record.mediaType ?? record.media_type
  if (
    typeof record.data === "string" &&
    (record.type === "image" || (typeof declared === "string" && declared.startsWith("image/")))
  ) {
    return decode(record.data)
  }
  return findImage(Object.values(record), depth + 1)
}

/** The picture a capture tool took, or undefined when it took none. */
export function visualEvidenceOf(event: ToolResultEvent): VisualEvidence | undefined {
  if (event.isError === true || !isCapture(event)) return undefined
  return findImage(event.result, 0)
}
