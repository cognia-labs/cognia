import { hasNoLeakingPiiDeep, redactText } from "@cognia/redact"
import type { SendContent, SendOptions } from "@cognia/agent-config-types"
import {
  assertSafeModelInput,
  assertSafeExternalContent,
  ContentSafetyBlockedError,
} from "@cognia/content-safety"

/**
 * Add private resource context to the provider-bound prompt. Callers must only
 * use this after plugin prompt hooks and visible-message construction so the
 * resource body never becomes part of the persisted user message.
 */
export function attachResourceContext(
  content: SendContent,
  resourceContext: string,
  header = "Current resource context"
): SendContent {
  if (!resourceContext) return content
  const contextBlock = `[${header}]\n${resourceContext}\n\n[User instruction]\n`
  return typeof content === "string"
    ? `${contextBlock}${content}`
    : [{ type: "text", text: contextBlock }, ...content]
}

const WITHHELD = "[External content withheld by content safety.]"

/** Reassess current canonical text, including edits; never mutate stored UI rows. */
function safeHistoryMessage<T>(message: T, enabled: boolean): T {
  if (!enabled || !message || typeof message !== "object") return message
  const record = message as Record<string, unknown>
  if (record.role === "system" || record.role === "developer") return message
  const parts = record.parts ?? record.content
  try {
    if (record.role === "user") {
      assertSafeModelInput(parts)
      // UI message tool-result parts may coexist with text, so inspect those
      // explicitly instead of treating their metadata as authored instructions.
      if (Array.isArray(parts))
        for (const part of parts) {
          if (part && typeof part === "object" && "output" in part)
            assertSafeExternalContent(part.output)
        }
    } else {
      assertSafeExternalContent(parts)
    }
    return message
  } catch (error) {
    if (!(error instanceof ContentSafetyBlockedError)) throw error
    return {
      ...record,
      ...(record.parts !== undefined
        ? { parts: [{ type: "text", text: WITHHELD }] }
        : { content: WITHHELD }),
    } as T
  }
}

export interface WorkbenchProviderPayload<TMessage = unknown> {
  content: SendContent
  messages: TMessage[]
  sendOptions: SendOptions
}

export class WorkbenchPiiGateBlocked extends Error {
  constructor() {
    super("Context Workbench provider payload failed the PII gate")
    this.name = "WorkbenchPiiGateBlocked"
  }
}

/** Strict base64 `data:` URL (entire string, matching `@cognia/redact`). */
const BASE64_DATA_URL_RE =
  /^data:([\w.+-]+\/[\w.+-]+)((?:;[\w.+-]+=[^;,]*)*);base64,([A-Za-z0-9+/]*={0,2})$/i
const BARE_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/
const STRICT_MIME_ESSENCE_RE = /^[\w.+-]+\/[\w.+-]+$/
/** Matches `@cognia/redact`'s `OPAQUE_BASE64_MIN_CHARS` for unverified binary blobs. */
const OPAQUE_BINARY_MIN_CHARS = 1024

function hasBinaryMediaMagic(base64: string): boolean {
  // Common binary image/audio/video/PDF container prefixes so small valid media
  // fixtures pass while short literal ASCII secrets (AWS keys, Luhn cards) are
  // still scanned by the PII gate.
  return (
    base64.startsWith("iVBORw0K") || // PNG
    base64.startsWith("/9j/") || // JPEG
    base64.startsWith("R0lGOD") || // GIF
    base64.startsWith("UklGR") || // WEBP / RIFF WAVE / AVI
    base64.startsWith("JVBERi0") || // PDF
    base64.startsWith("SUQz") || // MP3 ID3
    base64.startsWith("//uQ") || // MP3 frame sync
    base64.startsWith("//tQ") || // MP3 frame sync
    base64.startsWith("T2dnUw") || // Ogg
    base64.startsWith("ZkxhQw") || // FLAC
    base64.startsWith("AAAA") || // ISO BMFF / MP4 / MOV
    base64.startsWith("GkXf") // WebM / Matroska
  )
}

function isOpaqueBinaryPayload(base64: string): boolean {
  return base64.length >= OPAQUE_BINARY_MIN_CHARS || hasBinaryMediaMagic(base64)
}

function isTextLikeMediaType(mediaType: string): boolean {
  const mime = mediaType.split(";", 1)[0]!.trim().toLowerCase()
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/x-javascript" ||
    mime === "application/ecmascript" ||
    mime === "application/yaml" ||
    mime === "application/x-yaml" ||
    mime === "application/toml" ||
    mime === "application/sql" ||
    mime === "application/x-www-form-urlencoded" ||
    mime === "message/rfc822" ||
    mime === "image/svg+xml" ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  )
}

function redactMediaTypeParams(mediaType: string): string {
  const semi = mediaType.indexOf(";")
  const essence = (semi < 0 ? mediaType : mediaType.slice(0, semi)).trim()
  if (!STRICT_MIME_ESSENCE_RE.test(essence)) return redactText(mediaType).redacted
  if (semi < 0) return mediaType
  return `${mediaType.slice(0, semi)}${redactText(mediaType.slice(semi)).redacted}`
}

function isStrictBase64(value: string): boolean {
  return value.length > 0 && value.length % 4 === 0 && BARE_BASE64_RE.test(value)
}

function decodeBase64Utf8(payload: string): string | undefined {
  try {
    if (typeof Buffer !== "undefined") return Buffer.from(payload, "base64").toString("utf-8")
    const binary = atob(payload)
    return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)))
  } catch {
    return undefined
  }
}

function encodeBase64Utf8(text: string): string {
  if (typeof Buffer !== "undefined") return Buffer.from(text, "utf-8").toString("base64")
  const bytes = new TextEncoder().encode(text)
  let binary = ""
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary)
}

function redactStringLeaf(value: string): string {
  if (value.startsWith("data:")) {
    const match = BASE64_DATA_URL_RE.exec(value)
    if (match) {
      const [, mediaType = "", params = "", payload = ""] = match
      const safeParams = params ? redactText(params).redacted : ""
      if (!isTextLikeMediaType(mediaType)) {
        return `data:${mediaType}${safeParams};base64,${payload}`
      }
      const decoded = decodeBase64Utf8(payload)
      if (decoded !== undefined) {
        const redacted = redactText(decoded).redacted
        const encoded = redacted === decoded ? payload : encodeBase64Utf8(redacted)
        return `data:${mediaType}${safeParams};base64,${encoded}`
      }
    }
  }
  return redactText(value).redacted
}

function isBase64MediaSource(
  record: Record<string, unknown>
): record is Record<string, unknown> & { type: "base64"; media_type: string; data: string } {
  return (
    record.type === "base64" &&
    typeof record.media_type === "string" &&
    typeof record.data === "string" &&
    isStrictBase64(record.data)
  )
}

function isInlineMediaBlock(record: Record<string, unknown>): record is Record<string, unknown> & {
  type: "image" | "audio"
  data: string
  mimeType: string
} {
  return (
    (record.type === "image" || record.type === "audio") &&
    typeof record.data === "string" &&
    typeof record.mimeType === "string" &&
    record.mimeType.trim().length > 0 &&
    isStrictBase64(record.data)
  )
}

function isResourceBlobPayload(
  record: Record<string, unknown>
): record is Record<string, unknown> & { blob: string; mimeType?: string } {
  return typeof record.blob === "string" && isStrictBase64(record.blob)
}

function redactBase64PayloadForMime(data: string, mediaType: string): string {
  if (!isTextLikeMediaType(mediaType)) {
    return isOpaqueBinaryPayload(data) ? data : redactText(data).redacted
  }
  const decoded = decodeBase64Utf8(data)
  if (decoded === undefined) return redactText(data).redacted
  const redacted = redactText(decoded).redacted
  return redacted === decoded ? data : encodeBase64Utf8(redacted)
}

function redactValue(value: unknown, seen: WeakMap<object, unknown>, forPiiCheck = false): unknown {
  if (typeof value === "string") return forPiiCheck ? value : redactStringLeaf(value)
  if (value === null || typeof value !== "object") return value
  if (seen.has(value)) return seen.get(value)
  if (value instanceof Date) return new Date(value)
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return value

  if (Array.isArray(value)) {
    const output: unknown[] = []
    seen.set(value, output)
    value.forEach((item) => output.push(redactValue(item, seen, forPiiCheck)))
    return output
  }

  const record = value as Record<string, unknown>
  const output: Record<string, unknown> = {}
  seen.set(value, output)

  // Anthropic / SendContentBlock `{ type: "image" | "document", source: { type: "base64", media_type, data } }`.
  if (
    (record.type === "image" || record.type === "document") &&
    record.source &&
    typeof record.source === "object" &&
    !Array.isArray(record.source) &&
    isBase64MediaSource(record.source as Record<string, unknown>)
  ) {
    const source = record.source as Record<string, unknown> & {
      type: "base64"
      media_type: string
      data: string
    }
    const binary = !isTextLikeMediaType(source.media_type)
    Object.entries(record).forEach(([key, nested]) => {
      if (key === "source") {
        const nextSource: Record<string, unknown> = {}
        Object.entries(source).forEach(([sKey, sVal]) => {
          if (sKey === "data") {
            nextSource[sKey] = forPiiCheck
              ? binary
                ? isOpaqueBinaryPayload(source.data)
                  ? ""
                  : source.data
                : (decodeBase64Utf8(source.data) ?? source.data)
              : redactBase64PayloadForMime(source.data, source.media_type)
          } else if (sKey === "media_type") {
            nextSource[sKey] = forPiiCheck ? sVal : redactMediaTypeParams(source.media_type)
          } else if (sKey === "type") {
            nextSource[sKey] = sVal
          } else {
            nextSource[sKey] = redactValue(sVal, seen, forPiiCheck)
          }
        })
        output[key] = nextSource
      } else {
        output[key] = redactValue(nested, seen, forPiiCheck)
      }
    })
    return output
  }

  // Inline MCP / ACP media block `{ type: "image" | "audio", data, mimeType }` (binary or text-like SVG).
  if (isInlineMediaBlock(record)) {
    const binary = !isTextLikeMediaType(record.mimeType)
    Object.entries(record).forEach(([key, nested]) => {
      if (key === "data") {
        output[key] = forPiiCheck
          ? binary
            ? isOpaqueBinaryPayload(record.data)
              ? ""
              : record.data
            : (decodeBase64Utf8(record.data) ?? record.data)
          : redactBase64PayloadForMime(record.data, record.mimeType)
      } else if (key === "mimeType") {
        output[key] = forPiiCheck ? nested : redactMediaTypeParams(record.mimeType)
      } else if (key === "type") {
        output[key] = nested
      } else {
        output[key] = redactValue(nested, seen, forPiiCheck)
      }
    })
    return output
  }

  // Embedded resource `{ type: "resource", resource: { blob, mimeType, uri, ... } }`.
  if (
    record.type === "resource" &&
    record.resource &&
    typeof record.resource === "object" &&
    !Array.isArray(record.resource) &&
    isResourceBlobPayload(record.resource as Record<string, unknown>)
  ) {
    const resource = record.resource as Record<string, unknown> & {
      blob: string
      mimeType?: string
    }
    const explicitMime =
      typeof resource.mimeType === "string" && resource.mimeType.trim() ? resource.mimeType : null
    // When `mimeType` is omitted on an embedded resource blob, never assume
    // opaque binary: treat it as text-like so base64-encoded secrets cannot
    // smuggle past redaction or the PII gate (A01).
    const mime = explicitMime ?? "text/plain"
    const binary = explicitMime !== null && !isTextLikeMediaType(explicitMime)
    Object.entries(record).forEach(([key, nested]) => {
      if (key === "resource") {
        const nextResource: Record<string, unknown> = {}
        Object.entries(resource).forEach(([rKey, rVal]) => {
          if (rKey === "blob") {
            nextResource[rKey] = forPiiCheck
              ? binary
                ? isOpaqueBinaryPayload(resource.blob)
                  ? ""
                  : resource.blob
                : (decodeBase64Utf8(resource.blob) ?? resource.blob)
              : redactBase64PayloadForMime(resource.blob, mime)
          } else if (rKey === "mimeType" && typeof rVal === "string") {
            nextResource[rKey] = forPiiCheck ? rVal : redactMediaTypeParams(rVal)
          } else {
            nextResource[rKey] = redactValue(rVal, seen, forPiiCheck)
          }
        })
        output[key] = nextResource
      } else {
        output[key] = redactValue(nested, seen, forPiiCheck)
      }
    })
    return output
  }

  Object.entries(record).forEach(([key, nested]) => {
    output[key] = redactValue(nested, seen, forPiiCheck)
  })
  return output
}

/**
 * Assemble and gate the provider-visible workbench text immediately before
 * dispatch. Runtime configuration (env/MCP credentials, cwd, tool allowlists)
 * is copied verbatim because it is not prompt text and redacting it can break
 * authentication or tool execution.
 */
export function gateWorkbenchProviderPayload<TMessage>(
  payload: WorkbenchProviderPayload<TMessage>,
  resourceContext = "",
  header = "Current resource context"
): WorkbenchProviderPayload<TMessage> {
  const enabled = payload.sendOptions.contentSafety?.injectionProtection === true
  assertSafeModelInput(payload.content, enabled)
  let safeResource = resourceContext
  if (enabled && resourceContext) {
    try {
      assertSafeExternalContent(resourceContext)
    } catch (error) {
      if (!(error instanceof ContentSafetyBlockedError)) throw error
      safeResource = WITHHELD
    }
  }
  const content = redactValue(
    attachResourceContext(payload.content, safeResource, header),
    new WeakMap()
  ) as SendContent
  const messages = redactValue(
    payload.messages.map((m) => safeHistoryMessage(m, enabled)),
    new WeakMap()
  ) as TMessage[]
  const sendOptions: SendOptions = {
    ...payload.sendOptions,
    ...(payload.sendOptions.systemPrompt
      ? { systemPrompt: redactText(payload.sendOptions.systemPrompt).redacted }
      : {}),
    ...(payload.sendOptions.appendSystemPrompt
      ? { appendSystemPrompt: redactText(payload.sendOptions.appendSystemPrompt).redacted }
      : {}),
  }
  const providerVisibleText = {
    content: redactValue(content, new WeakMap(), true),
    messages: redactValue(messages, new WeakMap(), true),
    systemPrompt: sendOptions.systemPrompt,
    appendSystemPrompt: sendOptions.appendSystemPrompt,
  }
  if (!hasNoLeakingPiiDeep(providerVisibleText)) {
    throw new WorkbenchPiiGateBlocked()
  }
  return { content, messages, sendOptions }
}
