/**
 * Mixed-input helpers for an active Live Voice call (PG1).
 *
 * Lets a user type text, attach an image (extracted locally via the `ocr` port
 * when available), or quote a recent message from the bound chat session while
 * staying on the same live voice call — with strict fail-closed PII screening
 * and owner visibility filtering so withheld personal messages never leak.
 */

import type { UIMessage } from "ai"
import { prepareOwnerHistory } from "@/lib/execution/personal-visibility"
import { loadPort } from "@/lib/modules/ports"
import { screenLiveVoiceText } from "./reducer"

export interface LiveVoiceQuotableMessage {
  id: string
  role: "user" | "assistant"
  preview: string
  text: string
}

export interface LiveVoiceMixedImageAttachment {
  filename: string
  mimeType: string
  /** On-device OCR text extracted from the image, screened for PII. */
  extractedText?: string
  /** Original File kept for chat-lane handoff when delegating to the assistant. */
  file?: File
}

export interface LoadQuotableMessagesDeps {
  listMessages?: (sessionId: string) => Promise<UIMessage[]>
  limit?: number
}

function extractMessageText(message: UIMessage): string {
  const parts = Array.isArray(message.parts) ? message.parts : []
  const chunks: string[] = []
  for (const part of parts) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      const t = ((part as { text: string }).text ?? "").trim()
      if (t) chunks.push(t)
    }
  }
  return chunks.join("\n").trim()
}

/**
 * Load recent quotable messages from `sessionId` after applying owner personal
 * visibility withholding and PII screening (PG1).
 */
export async function loadQuotableSessionMessages(
  sessionId: string,
  deps: LoadQuotableMessagesDeps = {}
): Promise<LiveVoiceQuotableMessage[]> {
  if (!sessionId) return []
  const listMessages =
    deps.listMessages ??
    (async (id: string) => {
      const { listMessages: read } = await import("@/lib/db/messages")
      return read(id)
    })
  const limit = deps.limit ?? 8
  const history = await listMessages(sessionId)
  const visible = await prepareOwnerHistory(history.map((message) => ({ ...message, sessionId })))
  const out: LiveVoiceQuotableMessage[] = []
  for (const message of visible.messages) {
    if (message.role !== "user" && message.role !== "assistant") continue
    const raw = extractMessageText(message as UIMessage)
    if (!raw || raw.startsWith("[Withheld:")) continue
    const screened = screenLiveVoiceText(raw)
    if (!screened) continue
    out.push({
      id: message.id,
      role: message.role,
      text: screened,
      preview: screened.length > 96 ? `${screened.slice(0, 93)}…` : screened,
    })
  }
  return out.slice(-limit).reverse()
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "")
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image file"))
    reader.readAsDataURL(file)
  })
}

export interface ExtractMixedImageDeps {
  loadOcrPort?: () => ReturnType<typeof loadPort<"ocr">>
  readDataUrl?: (file: File) => Promise<string>
}

/**
 * Prepare a user-selected image attachment for mid-call mixed input.
 *
 * Uses on-device OCR through the `ocr` capability port so text inside a
 * screenshot or document reaches the live model safely without uploading raw
 * binary bytes over an audio-only socket, while retaining the `File` for full
 * multimodal delegation to the chat lane.
 */
export async function prepareLiveVoiceImageAttachment(
  file: File,
  deps: ExtractMixedImageDeps = {}
): Promise<LiveVoiceMixedImageAttachment> {
  const mimeType = file.type || "image/png"
  const base: LiveVoiceMixedImageAttachment = {
    filename: file.name || "image",
    mimeType,
    file,
  }
  try {
    const ocr = await (deps.loadOcrPort ? deps.loadOcrPort() : loadPort("ocr"))
    if (!ocr) return base
    const settings = await ocr.loadSettings()
    const dataUrl = await (deps.readDataUrl ? deps.readDataUrl(file) : readFileAsDataUrl(file))
    if (!dataUrl) return base
    const result = await ocr.extract(
      { source: { kind: "data-url", dataUrl, mimeType } },
      { ...ocr.deps({ settings }), onDeviceOnly: true }
    )
    const screened = screenLiveVoiceText(result.combinedText ?? "")
    if (screened) {
      return { ...base, extractedText: screened }
    }
  } catch {
    // Best-effort OCR: keep the attachment metadata/file even if OCR fails.
  }
  return base
}

export interface ComposeMixedInputOptions {
  text?: string
  quote?: Pick<LiveVoiceQuotableMessage, "role" | "text"> | null
  image?: Pick<LiveVoiceMixedImageAttachment, "filename" | "extractedText"> | null
}

/**
 * Compose and PII-screen a mid-call mixed-input turn combining typed text,
 * an optional quoted chat message, and an optional image attachment.
 */
export function composeLiveVoiceMixedPrompt(options: ComposeMixedInputOptions): string | null {
  const sections: string[] = []
  if (options.quote?.text.trim()) {
    const label = options.quote.role === "assistant" ? "Assistant" : "User"
    sections.push(`[Quoted ${label} message]\n${options.quote.text.trim()}`)
  }
  if (options.image) {
    if (options.image.extractedText?.trim()) {
      sections.push(
        `[Attached image: ${options.image.filename}]\n${options.image.extractedText.trim()}`
      )
    } else {
      sections.push(`[Attached image: ${options.image.filename}]`)
    }
  }
  if (options.text?.trim()) {
    sections.push(options.text.trim())
  }
  if (sections.length === 0) return null
  return screenLiveVoiceText(sections.join("\n\n"))
}
