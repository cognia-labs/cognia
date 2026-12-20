/**
 * Internal native gateway commands, shared by desktop and headless brains.
 *
 * This is separate from routing and telemetry: it owns the JSON round-trip
 * between the Rust proxy and existing host privacy/interceptor/model owners.
 * These names are deliberately absent from the public companion RPC catalog.
 */
import {
  hasNoLeakingPii,
  normalizeForRedaction,
  PII_PLACEHOLDER_SOURCE,
  redactText,
} from "@cognia/redact"
import {
  dispatchObserve,
  dispatchTransform,
  type GatewayInterceptorContext,
} from "@/lib/plugin/interceptors"

const COMMANDS = new Set([
  "gateway_privacy_prepare",
  "gateway_middleware_request",
  "gateway_middleware_provider",
  "gateway_middleware_event",
  "gateway_middleware_response",
  "gateway_middleware_usage",
  "gateway_bridge_search",
  "gateway_bridge_vision",
])

const IDENTITY_FIELDS = [
  "requestId",
  "sessionId",
  "ownerAccountId",
  "accountGeneration",
  "protocol",
  "modelAlias",
  "providerId",
  "sourceProviderId",
  "modelId",
  "accountId",
] as const

const PROTOCOL_ID_FIELDS = new Set([
  "model",
  "role",
  "type",
  "id",
  "tool_use_id",
  "tool_call_id",
  "call_id",
  "item_id",
  "previous_response_id",
  "conversation",
  "media_type",
  "mime_type",
  "mimeType",
])

const SAFE_PROTOCOL_ID_RE = /^[A-Za-z0-9_.:/-]{1,256}$/
const SAFE_OPAQUE_BLOB_RE = /^[A-Za-z0-9+/_.-]{1,524286}={0,2}$/
const VALID_MIME_TYPE_RE = /^[a-z0-9.+-]{1,64}\/[a-z0-9.+-]{1,64}$/i
const VALID_AUDIO_FORMAT_RE = /^[a-z0-9.+-]{1,16}$/i
// Unanchored, case-insensitive unambiguous secret patterns (consistent with Rust).
const EMBEDDED_SECRET_RE =
  /(?:sk-(?:ant-|proj-)?[a-z0-9_-]{16,}|[sr]k_(?:live|test)_[a-z0-9]{16,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|xox[abprs]-[a-z0-9-]{10,}|xapp-[a-z0-9-]{10,}|aiza[a-z0-9_-]{20,}|(?:akia|asia)[a-z0-9]{16}|(?:^|[^a-z0-9_.:/])1\/\/[0-9a-z_-]{20,}|\beyj[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b)/i
const CASE_SENSITIVE_ID_SECRET_RE =
  /\b(?:ASIA[A-Z0-9]{16}|EAA[A-Za-z0-9]{20,}|\d{6,10}:(?:AA[A-Za-z0-9_-]{30,}|[A-Za-z0-9_-]{34,35}))\b/
const ID_SSN_RE = /\b(\d{3})-(\d{2})-(\d{4})\b/g
const ID_CN_ID_RE = /\b\d{17}[\dXx]\b/
const ID_IPV4_RE = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g
const ID_IPV6_RE =
  /\b(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}\b|\b(?:[0-9a-fA-F]{1,4}:){2,}:(?:[0-9a-fA-F]{1,4}:?)*[0-9a-fA-F]{1,4}\b/
const ID_BANK_CARD_RE = /\b\d(?:[ -]?\d){12,18}\b/g

function passesLuhnDigits(digits: string): boolean {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48
    if (d < 0 || d > 9) return false
    if (double) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    double = !double
  }
  return sum % 10 === 0
}

function isLikelyBankCardToken(candidate: string): boolean {
  const digits = candidate.replace(/[ -]/g, "")
  if (digits.length < 13 || digits.length > 19 || !/^\d+$/.test(digits)) return false
  if (!passesLuhnDigits(digits)) return false
  if (digits.length <= 16) return true
  return /^62\d{14,17}$/.test(digits)
}

function containsNonIdPiiOrSecret(text: string): boolean {
  if (
    EMBEDDED_SECRET_RE.test(text) ||
    CASE_SENSITIVE_ID_SECRET_RE.test(text) ||
    ID_CN_ID_RE.test(text)
  ) {
    return true
  }
  if (ID_IPV6_RE.test(text)) return true
  for (const match of text.matchAll(ID_BANK_CARD_RE)) {
    if (isLikelyBankCardToken(match[0])) return true
  }
  for (const match of text.matchAll(ID_SSN_RE)) {
    const area = Number.parseInt(match[1] ?? "0", 10)
    const group = Number.parseInt(match[2] ?? "0", 10)
    const serial = Number.parseInt(match[3] ?? "0", 10)
    if (area > 0 && area !== 666 && area < 900 && group > 0 && serial > 0) return true
  }
  for (const match of text.matchAll(ID_IPV4_RE)) {
    const a = Number.parseInt(match[1] ?? "0", 10)
    const b = Number.parseInt(match[2] ?? "0", 10)
    const c = Number.parseInt(match[3] ?? "0", 10)
    const d = Number.parseInt(match[4] ?? "0", 10)
    if (a > 255 || b > 255 || c > 255 || d > 255) continue
    const isPrivate =
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a === 255 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    if (!isPrivate) return true
  }
  return false
}

function isSafeProtocolIdentifier(value: unknown): boolean {
  if (typeof value !== "string") return false
  return SAFE_PROTOCOL_ID_RE.test(value) && !containsNonIdPiiOrSecret(value)
}

const ALLOWED_BINARY_MEDIA_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/avif",
  "image/heic",
  "image/heif",
  "image/tiff",
  "image/x-icon",
  "application/pdf",
])
const STD_BASE64_DATA_RE = /^[A-Za-z0-9+/]{14,}={0,2}$/
const KNOWN_BINARY_MAGIC_RE = /^(?:JVBER|iVBOR|\/9j\/|R0lGOD|UklGR)/

function isSafeVendorSignature(value: unknown): boolean {
  if (typeof value !== "string") return false
  return SAFE_OPAQUE_BLOB_RE.test(value) && !containsNonIdPiiOrSecret(value)
}

function isValidOpaqueBase64(value: unknown): boolean {
  if (typeof value !== "string") return false
  if (!STD_BASE64_DATA_RE.test(value) || containsNonIdPiiOrSecret(value)) return false
  if (value.length < 1024 && !hasNoLeakingPii(value)) return false
  return true
}

function isValidNonTextMimeType(value: unknown): boolean {
  if (typeof value !== "string" || !VALID_MIME_TYPE_RE.test(value)) return false
  const lower = value.toLowerCase()
  return (
    ALLOWED_BINARY_MEDIA_MIMES.has(lower) ||
    lower.startsWith("audio/") ||
    lower.startsWith("video/")
  )
}

function normalizeBase64Payload(payload: string): string | null {
  const standard = payload.replace(/-/g, "+").replace(/_/g, "/")
  const remainder = standard.length % 4
  if (remainder === 1 || (remainder !== 0 && standard.endsWith("="))) return null
  return remainder === 0 ? standard : standard + "=".repeat(4 - remainder)
}

function decodeBase64Utf8(normalizedPayload: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(normalizedPayload, "base64").toString("utf-8")
  }
  const binary = atob(normalizedPayload)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new TextDecoder().decode(bytes)
}

function encodeBase64Utf8(text: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(text, "utf-8").toString("base64")
  }
  const bytes = new TextEncoder().encode(text)
  const chunkSize = 8192
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)))
  }
  return btoa(chunks.join(""))
}

function maskTextDataUrl(value: string, maskString: (text: string) => string): string | null {
  const match = BINARY_DATA_URL_RE.exec(value)
  if (!match) return null
  const [, mediaType = "", params = "", payload = ""] = match
  if (!isTextLikeMediaType(mediaType)) return null
  const normalizedPayload = normalizeBase64Payload(payload)
  if (normalizedPayload === null) return null
  try {
    const decoded = decodeBase64Utf8(normalizedPayload)
    const maskedParams = params ? maskString(params) : ""
    const maskedDecoded = maskString(decoded)
    if (maskedDecoded === decoded && maskedParams === params) return value
    const reencoded = encodeBase64Utf8(maskedDecoded)
    return `data:${mediaType}${maskedParams};base64,${reencoded}`
  } catch {
    return null
  }
}

function isVendorSignatureField(
  field: string,
  parentObj: Record<string, unknown> | undefined,
  parentField: string | undefined
): boolean {
  if (!parentObj) return false
  const kind = typeof parentObj.type === "string" ? parentObj.type : ""
  if (field === "signature") return kind === "thinking"
  if (field === "encrypted_content") return kind === "reasoning" || kind.startsWith("reasoning.")
  if (field === "thoughtSignature" || field === "thought_signature") {
    return (
      parentField === "parts" || object(parentObj.functionCall) || object(parentObj.function_call)
    )
  }
  return false
}

const TOOL_NAME_PARENTS = new Set([
  "tools",
  "function",
  "functionCall",
  "function_call",
  "functionResponse",
  "function_response",
  "tool_choice",
])

const BINARY_DATA_URL_RE =
  /^data:([\w.+-]+\/[\w.+-]+)((?:;[\w.+-]+(?:=[^;,]*)?)*);base64,([A-Za-z0-9+/_-]*={0,2})$/i
const OLLAMA_BASE64_IMAGE_RE = /^(?:iVBOR|\/9j\/|R0lGOD|UklGR)[A-Za-z0-9+/]*={0,2}$/
const PLACEHOLDER_KIND_RE = /^<([A-Z_]+)_\d{3,}>$/

function isTextLikeMediaType(mediaType: string): boolean {
  const mime = mediaType.toLowerCase()
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/yaml" ||
    mime === "image/svg+xml" ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  )
}

function isOpaqueBinaryDataUrl(value: string): boolean {
  const match = BINARY_DATA_URL_RE.exec(value)
  if (!match) return false
  const [, mediaType = "", params = "", payload = ""] = match
  if (!isValidNonTextMimeType(mediaType) || !hasNoLeakingPii(mediaType)) return false
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || containsNonIdPiiOrSecret(payload)) return false
  if (payload.length < 1024 && !hasNoLeakingPii(payload)) return false
  return hasNoLeakingPii(params)
}

function isOllamaOpaqueImage(value: unknown): boolean {
  if (typeof value !== "string") return false
  return (
    isOpaqueBinaryDataUrl(value) ||
    (OLLAMA_BASE64_IMAGE_RE.test(value) && isValidOpaqueBase64(value))
  )
}

function entersToolArgs(
  parentObj: Record<string, unknown>,
  parentField: string | undefined,
  key: string
): boolean {
  const kind = typeof parentObj.type === "string" ? parentObj.type : ""
  if (kind.endsWith("tool_use") && key === "input") return true
  if (
    kind.endsWith("_call") &&
    (key === "input" || key === "arguments" || key === "action" || key === "operation")
  ) {
    return true
  }
  if ((parentField === "functionCall" || parentField === "function_call") && key === "args") {
    return true
  }
  if (
    (parentField === "functionResponse" || parentField === "function_response") &&
    key === "response"
  ) {
    return true
  }
  if (parentField === "function" && key === "arguments") return true
  return false
}

function isToolNameContext(
  parentObj: Record<string, unknown>,
  parentField: string | undefined
): boolean {
  const kind = typeof parentObj.type === "string" ? parentObj.type : ""
  if (kind.endsWith("tool_use") || kind.endsWith("_call") || kind === "function") return true
  return parentField !== undefined && TOOL_NAME_PARENTS.has(parentField)
}

export interface GatewayPrivacyReplacement {
  placeholder: string
  original: string
}

export function isGatewayRuntimeCommand(command: string): boolean {
  return COMMANDS.has(command)
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("gateway_invalid_runtime_payload")
  return value
}

function contextOf(payload: Record<string, unknown>): GatewayInterceptorContext {
  requiredString(payload.requestId)
  if (!Number.isSafeInteger(payload.accountGeneration) || (payload.accountGeneration as number) < 0)
    throw new Error("gateway_invalid_runtime_payload")
  if (payload.ownerAccountId != null) requiredString(payload.ownerAccountId)
  if (payload.sessionId != null) requiredString(payload.sessionId)
  return {
    requestId: payload.requestId as string,
    accountGeneration: payload.accountGeneration as number,
    protocol: typeof payload.protocol === "string" ? payload.protocol : "unknown",
    modelAlias: typeof payload.modelAlias === "string" ? payload.modelAlias : "",
    ...(typeof payload.ownerAccountId === "string"
      ? { ownerAccountId: payload.ownerAccountId }
      : {}),
    ...(typeof payload.sessionId === "string" ? { sessionId: payload.sessionId } : {}),
    ...(typeof payload.providerId === "string" ? { providerId: payload.providerId } : {}),
    ...(typeof payload.modelId === "string" ? { modelId: payload.modelId } : {}),
  }
}

/** Recheck before sending and before publishing any result into the active DB. */
async function assertAuthority(context: GatewayInterceptorContext): Promise<void> {
  const [{ gatewayGetStatus }, { getActiveAccountId }] = await Promise.all([
    import("@/lib/tauri/gateway"),
    import("@/lib/accounts/active-account-id"),
  ])
  const status = await gatewayGetStatus()
  if (
    status.accountGeneration !== context.accountGeneration ||
    (context.ownerAccountId &&
      (context.ownerAccountId !== getActiveAccountId() ||
        (status.ownerAccountId && status.ownerAccountId !== context.ownerAccountId)))
  ) {
    throw new Error("gateway_account_changed")
  }
}

function freezeTree<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value)
    for (const entry of Object.values(value)) freezeTree(entry)
  }
  return value
}

function parseExistingReplacements(value: unknown): GatewayPrivacyReplacement[] {
  if (!Array.isArray(value)) return []
  const placeholderRe = new RegExp(`^${PII_PLACEHOLDER_SOURCE}$`)
  const out: GatewayPrivacyReplacement[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (!object(entry)) continue
    if (typeof entry.placeholder !== "string" || typeof entry.original !== "string") continue
    if (!placeholderRe.test(entry.placeholder) || seen.has(entry.placeholder)) continue
    seen.add(entry.placeholder)
    out.push({ placeholder: entry.placeholder, original: entry.original })
  }
  return out
}

function parseReservedPlaceholders(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const placeholderRe = new RegExp(`^${PII_PLACEHOLDER_SOURCE}$`)
  return value.filter(
    (entry): entry is string => typeof entry === "string" && placeholderRe.test(entry)
  )
}

function collectReservedPlaceholders(
  body: Record<string, unknown>,
  existing: readonly GatewayPrivacyReplacement[],
  extraReserved: readonly string[] = []
): Set<string> {
  const reserved = new Set<string>()
  const pattern = new RegExp(PII_PLACEHOLDER_SOURCE, "g")
  const scan = (text: string) => {
    for (const match of text.matchAll(pattern)) reserved.add(match[0])
    const normalized = normalizeForRedaction(text)
    if (normalized !== text) {
      for (const match of normalized.matchAll(pattern)) reserved.add(match[0])
    }
  }
  const visit = (value: unknown) => {
    if (typeof value === "string") {
      scan(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (object(value)) {
      for (const [k, v] of Object.entries(value)) {
        scan(k)
        visit(v)
      }
    }
  }
  visit(body)
  for (const entry of existing) reserved.add(entry.placeholder)
  for (const token of extraReserved) reserved.add(token)
  return reserved
}

function maskBody(
  body: Record<string, unknown>,
  existingReplacements: readonly GatewayPrivacyReplacement[] = [],
  extraReserved: readonly string[] = []
): {
  body: Record<string, unknown>
  replacements: GatewayPrivacyReplacement[]
} {
  const reserved = collectReservedPlaceholders(body, existingReplacements, extraReserved)
  const replacements: GatewayPrivacyReplacement[] = existingReplacements.map((entry) => ({
    placeholder: entry.placeholder,
    original: entry.original,
  }))
  const reusedByKindAndOriginal = new Map<string, string>()
  for (const entry of replacements) {
    const kind = PLACEHOLDER_KIND_RE.exec(entry.placeholder)?.[1]
    if (kind) {
      reusedByKindAndOriginal.set(`${kind}\0${entry.original}`, entry.placeholder)
    }
  }
  let counter = 1

  const maskString = (value: string): string => {
    // Canonical redactText starts its counter at one for each text. Hide
    // literal placeholders on the normalized view so a token formed after
    // stripping ANSI/control/bidi chars never collides with a new replacement.
    const normalized = normalizeForRedaction(value)
    let prefix = "__COGNIA_LITERAL_"
    while (normalized.includes(prefix)) prefix = `_${prefix}`
    const literals: string[] = []
    const escaped = normalized.replace(new RegExp(PII_PLACEHOLDER_SOURCE, "g"), (literal) => {
      literals.push(literal)
      return `${prefix}${literals.length - 1}__`
    })
    const result = redactText(escaped)
    let masked = result.redacted.replace(new RegExp(PII_PLACEHOLDER_SOURCE, "g"), (placeholder) => {
      const record = result.map[placeholder]
      if (!record) return placeholder
      const reuseKey = `${record.kind}\0${record.original}`
      const existing = reusedByKindAndOriginal.get(reuseKey)
      if (existing) return existing
      let unique: string
      do {
        unique = `<${record.kind}_${String(counter++).padStart(3, "0")}>`
      } while (reserved.has(unique))
      reserved.add(unique)
      reusedByKindAndOriginal.set(reuseKey, unique)
      replacements.push({ placeholder: unique, original: record.original })
      return unique
    })
    literals.forEach((literal, index) => {
      masked = masked.replace(`${prefix}${index}__`, literal)
    })
    return masked
  }

  const walk = (
    value: unknown,
    field: string | undefined,
    inToolArgs: boolean,
    inDynamicMap: boolean,
    parentObj?: Record<string, unknown>,
    parentField?: string
  ): unknown => {
    const effectiveParentField = field ?? parentField
    if (!inToolArgs && field) {
      if (PROTOCOL_ID_FIELDS.has(field) && isSafeProtocolIdentifier(value)) return value
      if (isVendorSignatureField(field, parentObj, parentField) && isSafeVendorSignature(value)) {
        return value
      }
      if (
        field === "name" &&
        parentObj &&
        isToolNameContext(parentObj, parentField) &&
        isSafeProtocolIdentifier(value)
      ) {
        return value
      }
      // Ollama `/api/chat` and `/api/generate` carry raw base64 images under `images`.
      if (field === "images" && Array.isArray(value)) {
        return value.map((entry) =>
          isOllamaOpaqueImage(entry)
            ? entry
            : walk(entry, undefined, false, inDynamicMap, parentObj, field)
        )
      }
      // OpenAI Responses `input_file` / Chat `file` string `file_data`, plus
      // Gemini object `fileData` / `file_data` references (outside tool args).
      if (field === "fileData" || field === "file_data") {
        if (typeof value === "string") {
          if (
            isOpaqueBinaryDataUrl(value) ||
            (KNOWN_BINARY_MAGIC_RE.test(value) && isValidOpaqueBase64(value))
          )
            return value
          const maskedDataUrl = maskTextDataUrl(value, maskString)
          if (maskedDataUrl !== null) return maskedDataUrl
          const normalized = normalizeBase64Payload(value)
          if (normalized !== null) {
            try {
              const decoded = decodeBase64Utf8(normalized)
              const maskedDecoded = maskString(decoded)
              if (maskedDecoded !== decoded) return encodeBase64Utf8(maskedDecoded)
            } catch {
              // Fall through to plain string masking.
            }
          }
          return maskString(value)
        }
        if (object(value)) {
          const hasMime = value.mimeType !== undefined || value.mime_type !== undefined
          const mimeOk =
            hasMime &&
            (value.mimeType === undefined || isValidNonTextMimeType(value.mimeType)) &&
            (value.mime_type === undefined || isValidNonTextMimeType(value.mime_type))
          if (mimeOk) {
            return Object.fromEntries(
              Object.entries(value).map(([k, v]) => {
                if (k === "mimeType" || k === "mime_type") return [k, v]
                if ((k === "fileUri" || k === "file_uri") && typeof v === "string") {
                  if (isOpaqueBinaryDataUrl(v)) return [k, v]
                  const maskedDataUrl = maskTextDataUrl(v, maskString)
                  return [k, maskedDataUrl ?? maskString(v)]
                }
                return [k, walk(v, k, false, inDynamicMap, value, field)]
              })
            )
          }
        }
      }
      if ((field === "inlineData" || field === "inline_data") && object(value)) {
        const hasMime = value.mimeType !== undefined || value.mime_type !== undefined
        const mimeOk =
          hasMime &&
          (value.mimeType === undefined || isValidNonTextMimeType(value.mimeType)) &&
          (value.mime_type === undefined || isValidNonTextMimeType(value.mime_type))
        if (isValidOpaqueBase64(value.data) && mimeOk) {
          return Object.fromEntries(
            Object.entries(value).map(([k, v]) => [
              k,
              k === "mimeType" || k === "mime_type" || k === "data"
                ? v
                : walk(v, k, false, inDynamicMap, value, field),
            ])
          )
        }
      }
      // OpenAI / Responses `image_url`, `video_url`, `input_audio`, `audio`.
      if (field === "image_url" || field === "video_url") {
        if (typeof value === "string") {
          if (isOpaqueBinaryDataUrl(value)) return value
          const maskedDataUrl = maskTextDataUrl(value, maskString)
          return maskedDataUrl ?? maskString(value)
        }
        if (object(value)) {
          return Object.fromEntries(
            Object.entries(value).map(([k, v]) => {
              if (k === "url" && typeof v === "string") {
                if (isOpaqueBinaryDataUrl(v)) return [k, v]
                const maskedDataUrl = maskTextDataUrl(v, maskString)
                return [k, maskedDataUrl ?? maskString(v)]
              }
              return [k, walk(v, k, false, inDynamicMap, value, field)]
            })
          )
        }
      }
      if ((field === "input_audio" || field === "audio") && object(value)) {
        const formatOk =
          typeof value.format === "string" && VALID_AUDIO_FORMAT_RE.test(value.format)
        if (isValidOpaqueBase64(value.data) && formatOk) {
          return Object.fromEntries(
            Object.entries(value).map(([k, v]) => [
              k,
              k === "data" || k === "format" ? v : walk(v, k, false, inDynamicMap, value, field),
            ])
          )
        }
      }
      // Anthropic `image` / `document` base64 source payload.
      if (
        field === "source" &&
        object(value) &&
        parentObj &&
        (parentObj.type === "image" || parentObj.type === "document") &&
        value.type === "base64" &&
        isValidOpaqueBase64(value.data)
      ) {
        const rawMime = value.media_type
        const mimeOk = isValidNonTextMimeType(rawMime)
        if (mimeOk) {
          return Object.fromEntries(
            Object.entries(value).map(([k, v]) => [
              k,
              k === "type" || k === "media_type" || k === "data"
                ? v
                : walk(v, k, false, inDynamicMap, value, field),
            ])
          )
        }
      }
    }

    if (typeof value === "string") {
      const maskedDataUrl = maskTextDataUrl(value, maskString)
      return maskedDataUrl ?? maskString(value)
    }
    if (Array.isArray(value)) {
      return value.map((entry) =>
        walk(entry, undefined, inToolArgs, inDynamicMap, parentObj, effectiveParentField)
      )
    }
    if (object(value)) {
      if (!inToolArgs) {
        // SystemOne / Google Decisions multimodal input parts carry binary base64 in `data`.
        const systemOneMediaMimeOk =
          typeof value.mime_type === "string" &&
          isValidNonTextMimeType(value.mime_type) &&
          ((value.type === "image" && value.mime_type.toLowerCase().startsWith("image/")) ||
            (value.type === "audio" && value.mime_type.toLowerCase().startsWith("audio/")) ||
            (value.type === "video" && value.mime_type.toLowerCase().startsWith("video/")) ||
            (value.type === "document" && value.mime_type.toLowerCase() === "application/pdf"))
        if (
          effectiveParentField === "input" &&
          systemOneMediaMimeOk &&
          typeof value.data === "string" &&
          KNOWN_BINARY_MAGIC_RE.test(value.data) &&
          isValidOpaqueBase64(value.data)
        ) {
          return Object.fromEntries(
            Object.entries(value).map(([k, v]) => [
              k,
              k === "type" || k === "mime_type" || k === "data"
                ? v
                : walk(v, k, false, inDynamicMap, value, effectiveParentField),
            ])
          )
        }
        // Anthropic redacted_thinking carries an opaque vendor blob in `data`.
        if (value.type === "redacted_thinking" && isSafeVendorSignature(value.data)) {
          return Object.fromEntries(
            Object.entries(value).map(([k, v]) => [
              k,
              k === "type" || k === "data"
                ? v
                : walk(v, k, false, inDynamicMap, value, effectiveParentField),
            ])
          )
        }
        // Anthropic signed thinking block: keep untouched when clean; if raw PII
        // must be redacted (e.g. privacy toggled mid-chat), drop the stale
        // signature rather than emit a mismatched (rewritten_thinking, old_sig)
        // pair (proxies cannot forge Anthropic's private-key signature).
        if (
          value.type === "thinking" &&
          typeof value.thinking === "string" &&
          isSafeVendorSignature(value.signature)
        ) {
          const maskedThinking = maskString(value.thinking)
          const thinkingChanged = maskedThinking !== value.thinking
          const entries: Array<[string, unknown]> = []
          for (const [k, v] of Object.entries(value)) {
            if (k === "thinking") {
              entries.push([k, thinkingChanged ? maskedThinking : v])
            } else if (k === "signature") {
              if (!thinkingChanged) entries.push([k, v])
            } else {
              entries.push([k, walk(v, k, false, inDynamicMap, value, effectiveParentField)])
            }
          }
          return Object.fromEntries(entries)
        }
      }

      const nextDynamicMap = inDynamicMap || inToolArgs || field === "metadata"
      const resultObj: Record<string, unknown> = Object.create(null)
      const usedKeys = new Set<string>()
      for (const [key, entry] of Object.entries(value)) {
        const childToolArgs = inToolArgs || entersToolArgs(value, effectiveParentField, key)
        const nextValue = walk(
          entry,
          key,
          childToolArgs,
          nextDynamicMap || childToolArgs,
          value,
          effectiveParentField
        )
        let nextKey = key
        if (nextDynamicMap) {
          const maskedKey = maskString(key)
          if (maskedKey !== key && !usedKeys.has(maskedKey) && !Object.hasOwn(value, maskedKey)) {
            nextKey = maskedKey
          }
        }
        usedKeys.add(nextKey)
        resultObj[nextKey] = nextValue
      }
      return resultObj
    }
    return value
  }
  return {
    body: walk(body, undefined, false, false) as Record<string, unknown>,
    replacements,
  }
}

async function middleware(
  command: string,
  payload: Record<string, unknown>,
  context: GatewayInterceptorContext
): Promise<Record<string, unknown>> {
  const dispatchContext = {
    operationId: `gateway:${context.requestId}`,
    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    deadlineBudgetMs: command === "gateway_middleware_event" ? 1_000 : 2_000,
  }
  // A plugin receives a snapshot, never the native bridge's mutable identity.
  const input = freezeTree(structuredClone(payload))
  if (command === "gateway_middleware_usage") {
    dispatchObserve("gateway.usage.recorded", input, dispatchContext)
    return { recorded: true }
  }
  const point = {
    gateway_middleware_request: "gateway.request.prepare",
    gateway_middleware_provider: "gateway.provider.prepare",
    gateway_middleware_event: "gateway.stream.transform",
    gateway_middleware_response: "gateway.response.transform",
  }[command]
  if (!point) throw new Error("gateway_unknown_runtime_command")
  const transformed = await dispatchTransform(point, input, {
    ...dispatchContext,
    invariantFields: IDENTITY_FIELDS,
  })
  const value = transformed.value
  if (!object(value)) throw new Error("gateway_invalid_runtime_payload")
  // A deep-frozen input also prevents in-place mutation from evading the
  // dispatcher's scalar invariant comparison; this final check covers output.
  for (const field of IDENTITY_FIELDS) {
    if (value[field] !== payload[field]) throw new Error(`gateway_identity_changed:${field}`)
  }
  await assertAuthority(context)
  if (command === "gateway_middleware_event") {
    if (typeof value.event !== "string" || value.data == null)
      throw new Error("gateway_invalid_stream_event")
    return { event: value.event, data: value.data }
  }
  if (!object(value.body)) throw new Error("gateway_invalid_runtime_body")
  return { body: value.body }
}

function safeText(value: unknown): string {
  const text = requiredString(value)
  const maxPromptBytes = 64 * 1024
  if (text.length > maxPromptBytes || new TextEncoder().encode(text).byteLength > maxPromptBytes)
    throw new Error("gateway_bridge_prompt_too_large")
  if (!hasNoLeakingPii(text)) throw new Error("gateway_bridge_pii_blocked")
  return text
}

function inlineImages(value: unknown): Array<{ image: Uint8Array; mediaType: string }> {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8)
    throw new Error("gateway_bridge_inline_images_required")
  let bytes = 0
  return value.map((entry) => {
    if (
      typeof entry !== "string" ||
      !/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]*={0,2}$/.test(entry)
    )
      throw new Error("gateway_bridge_inline_images_required")
    const encoded = entry.slice(entry.indexOf(",") + 1)
    if (encoded.length === 0 || encoded.length % 4 !== 0)
      throw new Error("gateway_bridge_inline_images_required")
    bytes += Math.floor((encoded.length * 3) / 4)
    if (bytes > 20 * 1024 * 1024) throw new Error("gateway_bridge_images_too_large")
    return {
      image: Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)),
      mediaType: entry.slice("data:".length, entry.indexOf(";")),
    }
  })
}

interface NativeBridgeLease {
  baseUrl: string
  secret: string
  modelId: string
  credentialHash: string
}

function nativeLeaseOf(
  payload: Record<string, unknown>,
  modelId: string
): NativeBridgeLease | null {
  if (payload.nativeLease === undefined) return null
  const lease = payload.nativeLease
  if (!object(lease)) throw new Error("gateway_invalid_native_lease")
  let endpoint: URL
  try {
    endpoint = new URL(requiredString(lease.baseUrl))
  } catch {
    throw new Error("gateway_invalid_native_lease")
  }
  if (
    endpoint.protocol !== "http:" ||
    endpoint.hostname !== "127.0.0.1" ||
    !endpoint.port ||
    !["/v1", "/v1/"].includes(endpoint.pathname) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    lease.modelId !== modelId ||
    typeof lease.secret !== "string" ||
    !lease.secret ||
    lease.secret.length > 1_024 ||
    typeof lease.credentialHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(lease.credentialHash) ||
    lease.credentialHash !== payload.expectedCredentialHash
  )
    throw new Error("gateway_invalid_native_lease")
  return lease as unknown as NativeBridgeLease
}

async function credentialHash(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

async function modelBridge(
  command: string,
  payload: Record<string, unknown>,
  context: GatewayInterceptorContext
): Promise<Record<string, unknown>> {
  const providerId = requiredString(payload.sourceProviderId ?? context.providerId)
  const modelId = requiredString(context.modelId)
  const nativeLease = nativeLeaseOf(payload, modelId)
  const resolutionProviderId = nativeLease ? "cognia-gateway-internal-bridge" : providerId
  const feature = command === "gateway_bridge_search" ? "search" : "vision"
  const prompt = safeText(feature === "search" ? payload.query : payload.prompt)
  const images = feature === "vision" ? inlineImages(payload.images) : []
  const [
    { getSettings },
    provider,
    { beginLedgeredGeneration, usageOfResult },
    { generateText },
    { recordSurfaceUsage, swallowUsageWrite },
    streaming,
  ] = await Promise.all([
    import("@/lib/db/settings"),
    import("@/lib/ai/provider-consumption"),
    import("@/lib/ai/ledgered-model-call"),
    import("ai"),
    import("@/lib/db/session-usage"),
    import("@/lib/runtime/streaming-fetch"),
  ])
  const settings = await getSettings()
  let transientSettings = settings
  if (nativeLease) {
    // Only the native owner can issue this one-use ticket. Original provider
    // credentials stay in Rust; no fallback or unrelated settings are read.
    transientSettings = {
      ...settings,
      providerSettings: {},
      customProviders: [
        {
          id: resolutionProviderId,
          providerId: resolutionProviderId,
          name: resolutionProviderId,
          isCustom: true,
          customName: "Cognia gateway internal bridge",
          customModels: [modelId],
          models: [],
          enabled: true,
          apiProtocol: "openai",
          apiFlavor: "chat",
          baseURL: nativeLease.baseUrl,
          apiKey: nativeLease.secret,
          defaultModel: modelId,
        },
      ],
    }
  } else if (payload.accountId != null) {
    const providerAccountId = requiredString(payload.accountId)
    const { resolveSubscriptionProviderCredential } =
      await import("@/lib/ai/providers/provider-attempt-options")
    const credential = await resolveSubscriptionProviderCredential(
      providerId,
      settings,
      providerAccountId
    )
    if (!credential) throw new Error("gateway_bridge_credentials_unavailable")
    transientSettings = {
      ...settings,
      providerSettings: {
        ...settings.providerSettings,
        [providerId]: {
          ...settings.providerSettings?.[providerId],
          providerId,
          defaultModel: modelId,
          enabled: settings.providerSettings?.[providerId]?.enabled ?? true,
          apiKey: credential.apiKey,
          baseURL: credential.baseURL,
          customHeaders: credential.headers,
          ...(credential.protocol ? { apiProtocol: credential.protocol } : {}),
          ...(credential.apiFlavor ? { apiFlavor: credential.apiFlavor } : {}),
        },
      },
      customProviders: settings.customProviders?.map((entry) =>
        entry.id === providerId
          ? {
              ...entry,
              apiKey: credential.apiKey,
              baseURL: credential.baseURL,
              customHeaders: credential.headers,
              ...(credential.protocol ? { protocol: credential.protocol } : {}),
              ...(credential.apiFlavor ? { apiFlavor: credential.apiFlavor } : {}),
            }
          : entry
      ),
    }
  }
  const snapshot = provider.createProviderSettingsSnapshot({
    defaultProvider: resolutionProviderId,
    providerSettings: transientSettings.providerSettings,
    customProviders: transientSettings.customProviders,
  })
  const resolved = provider.resolveFeatureProvider(
    {
      featureId: `gateway-${feature}`,
      routeProfile: feature === "vision" ? "vision" : "general-text",
      selectionMode: "explicit-provider",
      providerId: resolutionProviderId,
      fallbackMode: "none",
    },
    snapshot
  )
  if (resolved.kind !== "resolved") throw new Error("gateway_bridge_credentials_unavailable")
  if (
    !nativeLease &&
    payload.expectedCredentialHash !== undefined &&
    (typeof payload.expectedCredentialHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(payload.expectedCredentialHash) ||
      (await credentialHash(resolved.apiKey ?? "")) !== payload.expectedCredentialHash)
  ) {
    throw new Error("gateway_bridge_credential_changed")
  }
  let modelFetch: typeof fetch
  if (nativeLease) {
    const { proxyFetch } = await import("@/lib/network/proxy-fetch")
    modelFetch = (input, init) => proxyFetch(input, { ...init, timeout: 60_000 })
  } else {
    modelFetch = streaming.getStreamingFetch()
  }
  const model = provider.createFeatureProviderModel(
    { ...resolved, model: modelId },
    {
      fetch: modelFetch,
      headers: streaming.browserDirectHeaders(resolved.protocol),
    }
  )
  let searchResult: unknown
  let finalPrompt = prompt
  if (feature === "search") {
    const { searchWithSettings } = await import("@/lib/search/configured-search-core")
    const maxResults = payload.maxResults === undefined ? 5 : payload.maxResults
    if (!Number.isInteger(maxResults) || (maxResults as number) < 1 || (maxResults as number) > 20)
      throw new Error("gateway_invalid_runtime_payload")
    await assertAuthority(context)
    searchResult = await searchWithSettings(prompt, {
      settings,
      options: { maxResults: maxResults as number },
      scope: context.ownerAccountId ?? "gateway",
      signal: AbortSignal.timeout(60_000),
    })
    // Search results are untrusted source text. The canonical gate is applied
    // again before synthesis; credentials and request metadata never enter it.
    const { wrapUntrustedContent } = await import("@/lib/web/untrusted-content")
    finalPrompt = `Answer the query using the search results. Cite source URLs.\nQuery: ${prompt}\n${wrapUntrustedContent(redactText(JSON.stringify(searchResult)).redacted)}`
    safeText(finalPrompt)
  }
  await assertAuthority(context)
  const lease = await beginLedgeredGeneration({
    binding: {
      surface: "utilityLedger",
      origin: "utility",
      featureId: `gateway-${feature}`,
      providerId,
      modelId,
      workspaceId: null,
    },
    prompt: finalPrompt,
    maxOutputTokens: 2_048,
    settings,
  })
  const started = Date.now()
  let result: Awaited<ReturnType<typeof generateText>>
  try {
    await assertAuthority(context)
    result = await generateText({
      model,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: finalPrompt },
            ...images.map(({ image, mediaType }) => ({
              type: "file" as const,
              data: { type: "data" as const, data: image },
              mediaType,
            })),
          ],
        },
      ],
      maxOutputTokens: 2_048,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(60_000),
      ...lease?.options,
    })
    await lease?.succeeded(usageOfResult(result.usage, result.providerMetadata))
  } catch (error) {
    await lease?.failed(error)
    throw error
  }
  await assertAuthority(context)
  if (!result.text.trim()) throw new Error("gateway_bridge_empty_response")
  const tokens = usageOfResult(result.usage, result.providerMetadata)
  if (!nativeLease)
    swallowUsageWrite(
      recordSurfaceUsage({
        surface: "gateway",
        operationId: `bridge:${context.requestId}:${feature}`,
        scopeId: context.sessionId ?? context.requestId,
        usage: {
          inputTokens: tokens?.inputTokens ?? 0,
          outputTokens: tokens?.outputTokens ?? 0,
          cacheReadTokens: tokens?.cacheReadTokens,
          cacheCreationTokens: tokens?.cacheWriteTokens,
          providerId,
          model: modelId,
          durationMs: Date.now() - started,
          usageBasis: "provider-reported",
        },
      })
    )
  return {
    text: result.text,
    usage: {
      inputTokens: tokens?.inputTokens ?? 0,
      outputTokens: tokens?.outputTokens ?? 0,
      cacheReadTokens: tokens?.cacheReadTokens ?? 0,
      cacheWriteTokens: tokens?.cacheWriteTokens ?? 0,
    },
    ...(searchResult ? { search: searchResult } : {}),
  }
}

export async function dispatchGatewayRuntimeCommand(
  command: string,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  if (!isGatewayRuntimeCommand(command)) throw new Error("gateway_unknown_runtime_command")
  const context = contextOf(payload)
  await assertAuthority(context)
  if (command === "gateway_privacy_prepare") {
    if (!object(payload.body)) throw new Error("gateway_invalid_runtime_body")
    return maskBody(
      payload.body,
      parseExistingReplacements(payload.existingReplacements),
      parseReservedPlaceholders(payload.reservedPlaceholders)
    )
  }
  if (command.startsWith("gateway_middleware_")) return middleware(command, payload, context)
  return modelBridge(command, payload, context)
}
