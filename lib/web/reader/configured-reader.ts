/**
 * The configured Reader behind `web_fetch`.
 *
 * One logical read = one settings snapshot (`ReaderPolicy`), one runtime
 * scope, one cancellation signal, one deadline, one terminal outcome.
 *
 * Routing:
 * - **Direct-only requests** — `format: "raw"`, a non-GET method, a body, or
 *   caller-supplied target headers — only ever use the host's own HTTP path.
 *   Their URL, body, headers and cookies are never handed to a cloud reader,
 *   and a non-idempotent request is never replayed.
 * - **Private / loopback / link-local targets** — direct only, and only when
 *   the host allows private hosts. No third-party reader, ever.
 * - **Public bodyless GET** — `auto`: the origin platform scraper (WeChat,
 *   YouTube) or FxTwitter when enabled and applicable, then direct + local
 *   extraction, then — only after a fallback-eligible failure and only when
 *   external fallback is on — the enabled external readers in priority order.
 *   A pinned reader (`reader` argument) serves the request or fails with a
 *   structured reason; it never silently becomes another reader unless the
 *   caller passes `allowFallback: true`. A configured `defaultReader` is tried
 *   first and falls back per policy.
 *
 * Fallback-eligible failures: network rejection, too-little extracted text,
 * convertible binary (PDF), a public anti-bot answer, an attempt timeout, a
 * vendor failure. Terminal: 404/410, a login/paywall/auth challenge, an
 * ambiguous 403, a policy refusal, an oversized body, unsupported content,
 * cancellation, and the operation deadline.
 *
 * Budgets come from `@cognia/web-search/operation-policy`: 60 s per read,
 * 20 s per attempt, 3 attempts, 8 MiB decoded body, bounded admission per
 * scope. After cancellation or an authority change nothing further runs: no
 * fallback, no distillation, no cache write, no late result.
 */

import type {
  CredentialedWebReaderId,
  WebReaderDistillation,
  WebReaderId,
} from "@cognia/agent-config-types"
import { CREDENTIALED_WEB_READER_IDS, REMOTE_WEB_READER_IDS } from "@cognia/agent-config-types"
import { parseHTML } from "@cognia/document/parsers/html-parser"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { isPrivateOrLocalHost } from "@cognia/network-guard"
import {
  createAttemptSignal,
  createOperationDeadline,
  EXTRACTED_RESULT_MAX_CHARS,
  getOperationAdmission,
  isAbortLike,
  isTimeoutLike,
  OperationAdmissionError,
  RAW_RESULT_MAX_CHARS,
  READ_ATTEMPT_BUDGET_MS,
  RESPONSE_BYTE_CEILING,
  type OperationAdmission,
} from "@cognia/web-search/operation-policy"
import {
  decodeResponseBytes,
  encodeBytesBase64,
  isBodylessResponse,
  isInvalidEncodedBytes,
  isResponseTooLarge,
  isUnsupportedCharset,
  parseContentTypeCharset,
  readBytesBounded,
  ResponseTooLargeError,
} from "@cognia/web-search/bounded-response"
import { opaqueDigest } from "@cognia/web-search/search-cache"
import type { PluginHostToolErrorCode } from "@/types/plugin/plugin-host-tools"
import {
  assertFetchTargetAllowed,
  evaluateFetchTarget,
  FetchTargetBlockedError,
} from "@/lib/web/fetch-guard"
import { fetchCacheKey, representationSize, type FetchCacheLike } from "@/lib/web/fetch-cache"
import { resolvePrompt } from "@/lib/prompts/resolve"
import { definePrompt } from "@/lib/prompts/types"
import { platformReaderFor, readPlatform } from "./dispatch"
import { readViaJina } from "./jina"
import { isCredentialedUrl, sameNormalizedUrl, stripCrossOriginHeaders } from "./types"
import { classifyVendorStatus, readWithVendor } from "./vendor-readers"
import {
  boundedDetail,
  isFallbackEligible,
  type ReadContent,
  type ReadFailure,
  type ReadFailureClass,
  type StageOutcome,
  type StatusSource,
} from "./read-outcome"
import type { ReaderPolicy } from "./reader-settings"

/** How `web_fetch` should present the response body. */
export type FetchFormat = "auto" | "text" | "raw"

export interface ReadRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  /** Read-window cap, in CHARACTERS (legacy name; clamped to the shared output ceiling). */
  maxBytes?: number
  format?: FetchFormat
  prompt?: string
  /** Read-window start, in characters. */
  offset?: number
  /** Snapshot identifier returned by an earlier page read to enforce same-version paging. */
  snapshotId?: string
  /** Pin one reader. Strict unless `allowFallback: true`. */
  reader?: WebReaderId
  /** `false` turns a configured default reader into a strict pin; `true` lets a pinned reader fall back. */
  allowFallback?: boolean
}

export interface DistillationCoverage {
  inspectedChars: number
  totalChars: number
  partial: boolean
  ranges?: Array<{ start: number; end: number }>
}

/** Distill page text down to just the content relevant to `prompt`. */
export type FetchSummarize = ((
  text: string,
  prompt: string,
  signal?: AbortSignal
) => Promise<string>) & {
  /**
   * The extractor's current instructions (its resolved system prompt). Part of
   * a distilled read's cache identity, so a customized extraction prompt
   * (ADR-0236) is never answered from a distillation made under the old one.
   */
  instructions?: () => string
  /**
   * Optional extended entry returning both the distilled text and how much of
   * the page was inspected when the page exceeded the extractor input budget.
   */
  distillWithCoverage?: (
    text: string,
    prompt: string,
    signal?: AbortSignal
  ) => Promise<{ text: string; coverage?: DistillationCoverage }>
}

export interface ReaderHostDeps {
  policy: ReaderPolicy
  /** The host's own transport for direct reads, platform scrapers, FxTwitter and Jina. */
  fetchImpl?: typeof fetch
  userAgent?: string
  summarize?: FetchSummarize
  signal?: AbortSignal
  cache?: FetchCacheLike
  /** Runtime/account scope (opaque); isolates cache and admission. */
  scope?: string
  /**
   * The current authority. Compared with `scope` before every outbound stage,
   * before distillation, before a cache hit is served and before publishing; a
   * mismatch (account switch, or the host revoking the settings this read was
   * planned under) stops the read immediately.
   */
  activeScope?: () => string | undefined
  allowPrivateHosts?: boolean
  /** The stored vendor credential for a vendor reader, or undefined. */
  credentialFor?: (reader: CredentialedWebReaderId) => string | undefined
  /**
   * Readers this host can physically reach (e.g. Jina needs a CORS-free
   * transport). Absent ⇒ every reader is reachable.
   */
  hostReachable?: Partial<Record<WebReaderId, boolean>>
  /** Whether the transport cancels the physical request on abort (disclosed when false). */
  transportCancels?: boolean
  /**
   * Whether the transport honors `redirect: "manual"` so each redirect hop can
   * be checked before it is followed. Defaults to `true`. When `false`, any
   * redirect followed automatically without hop checks is refused unless
   * private hosts are explicitly allowed.
   */
  transportManualRedirects?: boolean
  admission?: OperationAdmission
  /** Test seams. */
  attemptBudgetMs?: number
  byteCeiling?: number
}

export type ReaderFailureReason =
  | "invalid-url"
  | "credentialed-url"
  | "conflicting-mode"
  | "reader-not-allowed"
  | "reader-unavailable"
  | "blocked-target"
  | "private-target"
  | "sensitive-data"
  | "too-large"
  | "cancelled"
  | "timeout"
  | "scope-changed"
  | "snapshot-changed"
  | "admission-full"
  | "distillation-unavailable"
  | "distillation-failed"
  | "unsupported-content"
  | "not-found"
  | "auth-required"
  | "all-readers-failed"

export interface ReaderFailureResult {
  ok: false
  code: PluginHostToolErrorCode
  error: string
  reason: ReaderFailureReason
}

/**
 * The question a distilled read asks when the caller supplied none
 * (ADR-0236). Resolved synchronously from the loaded snapshot, like the
 * extractor's own instructions.
 */
export const READER_DISTILL_PROMPT = definePrompt({
  id: "knowledge.web.reader-distill",
  contractVersion: 1,
  kind: "feature-template",
  group: "knowledge",
  operation: "replace-template",
  scopes: ["account"],
  activation: "next-operation",
  risk: "ordinary",
  hosts: ["app", "cli"],
  maxChars: 2_000,
  outputContract:
    "The extraction question for a best-effort or required distillation that names no prompt of its own; it is part of the read's cache key.",
  consumers: ["lib/web/reader/configured-reader.ts"],
  defaultBody:
    "Summarize the key facts, figures, names, dates, quotes, and conclusions on this page.",
})

/** Below this many characters, local extraction is "thin" (a JS-rendered page). */
const MIN_LOCAL_EXTRACT = 200

const ANTI_BOT_MARKERS =
  /(just a moment|cf-chl|cf_chl|attention required|captcha|ddos-guard|datadome|perimeterx|_incapsula_|access denied by|checking your browser)/i

/** Imperative sign-in / subscription gate phrases. */
const AUTH_GATE_PHRASES =
  /(sign[ -]?in to continue|log[ -]?in to continue|please (?:sign|log)[ -]?in|you must (?:be )?log(?:ged)?[ -]?in|subscribe to (?:continue|read)|登录后(?:查看|继续|阅读)|请先登录)/i

/** Weak topical words that also occur in normal articles discussing paywalls. */
const WEAK_PAYWALL_MARKERS = /(paywall|members only|subscription required|subscriber[- ]only)/i

/** Strong structural login/paywall HTML forms (password inputs or auth forms). */
const AUTH_FORM_MARKERS =
  /(<input\b[^>]*\btype\s*=\s*["']?password["']?|<form\b[^>]*\b(?:login|log-in|signin|sign-in|auth|subscribe|paywall)\b)/i

/**
 * Auth/subscribe CTA links or buttons outside site-wide navigation chrome.
 * Uses linear-time `\s*(?:<[^>]+>\s*)*` (never `(?:\s*<[^>]+>\s*)*`, which
 * exhibits exponential ReDoS backtracking on space-separated nested tags) and
 * terminates href segments at `/`, `?`, `#`, or the closing quote so bare
 * `/login` and `/subscribe` links match while `/blog/paywall-economics` does not.
 */
const MAIN_AUTH_CTA_MARKERS =
  /(<a\b[^>]*\bhref\s*=\s*["'][^"']*\/(?:login|log-in|signin|sign-in|subscribe|paywall)(?=[/?#"'])[^"']*["']|<(?:a|button)\b[^>]*>\s*(?:<[^>]+>\s*)*(?:sign[ -]?in|log[ -]?in|subscribe|登录|立即登录|订阅)\s*(?:<[^>]+>\s*)*<\/(?:a|button)>)/i

const CHROME_TAGS = new Set(["script", "style", "noscript", "header", "nav", "footer", "aside"])
const RAW_TEXT_TAGS = new Set(["script", "style", "noscript"])

/**
 * Linear-time, nesting-aware removal of site-wide chrome and non-content tags
 * (`script`, `style`, `noscript`, `header`, `nav`, `footer`, `aside`), so
 * navbar "Sign in" links, footer newsletter forms, nested headers, and
 * `<script>` templates cannot mimic a login/paywall gate.
 */
function stripChromeHtml(html: string): string {
  const tagRe = /<(\/?)([a-z][a-z0-9-]*)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi
  const stack: string[] = []
  let out = ""
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = tagRe.exec(html)) !== null) {
    const isClose = match[1] === "/"
    const tag = match[2].toLowerCase()
    const raw = match[0]
    if (!CHROME_TAGS.has(tag)) continue
    if (!isClose) {
      if (raw.endsWith("/>")) continue
      if (stack.length === 0) out += html.slice(lastIndex, match.index)
      if (RAW_TEXT_TAGS.has(tag)) {
        // HTML5 raw-text elements end at the first matching `</tag>` regardless
        // of quotes or `<header>` substrings inside JS/CSS content.
        const closeRe = new RegExp(`<\\/${tag}\\s*>`, "gi")
        closeRe.lastIndex = tagRe.lastIndex
        const closeMatch = closeRe.exec(html)
        if (!closeMatch) {
          return stack.length === 0 ? `${out} ` : out
        }
        tagRe.lastIndex = closeRe.lastIndex
        if (stack.length === 0) {
          out += " "
          lastIndex = tagRe.lastIndex
        }
        continue
      }
      stack.push(tag)
    } else {
      const idx = stack.lastIndexOf(tag)
      if (idx >= 0) {
        stack.length = idx
        if (stack.length === 0) {
          out += " "
          lastIndex = tagRe.lastIndex
        }
      }
    }
  }
  if (stack.length === 0) out += html.slice(lastIndex)
  return out
}

function hasAuthWallStructure(rawHtml: string): boolean {
  const mainHtml = stripChromeHtml(rawHtml)
  return AUTH_FORM_MARKERS.test(mainHtml) || MAIN_AUTH_CTA_MARKERS.test(mainHtml)
}

function isAuthWallPage(text: string, rawHtml: string): boolean {
  if (!text || text.length >= MIN_LOCAL_EXTRACT) return false
  const mainHtml = stripChromeHtml(rawHtml)
  const hasAuthForm = AUTH_FORM_MARKERS.test(mainHtml)
  const hasMainAuthCta = MAIN_AUTH_CTA_MARKERS.test(mainHtml)
  const hasArticleTag = /<article\b/i.test(mainHtml)
  if (AUTH_GATE_PHRASES.test(text)) {
    // Either paired with a real auth form/main-body CTA, or a bare gate stub with no article prose.
    return hasAuthForm || hasMainAuthCta || (!hasArticleTag && text.length <= 80)
  }
  // Topical words like "paywall" or "members only" need an actual auth form or a
  // non-chrome main-body gate CTA (header/nav/footer/script are already stripped),
  // so short public articles discussing paywalls are never misclassified while
  // real paywall stubs inside `<article>` with an inline Subscribe/Sign-in CTA are caught.
  if (WEAK_PAYWALL_MARKERS.test(text)) {
    return hasAuthForm || hasMainAuthCta
  }
  return false
}

function fail(
  code: PluginHostToolErrorCode,
  reason: ReaderFailureReason,
  error: string
): ReaderFailureResult {
  return { ok: false, code, reason, error }
}

function isTextualContentType(contentType: string): boolean {
  if (!contentType.trim()) return true
  const c = contentType.toLowerCase()
  if (c.startsWith("text/")) return true
  return /(json|xml|xhtml|javascript|ecmascript|csv|yaml|html|markdown|graphql|x-www-form-urlencoded|plain)/.test(
    c
  )
}

function isHtmlResponse(contentType: string, raw: string): boolean {
  if (/\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)) return true
  if (contentType.trim()) return false
  return /^\s*<(?:!doctype\s+html|html|head|body|article|main|section|div|p|h[1-6])\b/i.test(raw)
}

function looksLikePdf(contentType: string, url: string): boolean {
  return /application\/pdf/i.test(contentType) || /\.pdf(?:$|[?#])/i.test(url)
}

function computeSnapshotId(url: string, content: string): string {
  return `snap:${content.length.toString(36)}:${opaqueDigest(`${url}\u0000${content}`)}`
}

/**
 * Slice a `[offset, offset+cap)` window out of `text`. Offsets and caps are
 * character counts (the legacy `maxBytes` name notwithstanding).
 */
export function windowText(
  text: string,
  offset: number | undefined,
  cap: number
): { slice: string; total: number; start: number; truncated: boolean; nextOffset?: number } {
  const total = text.length
  const start =
    typeof offset === "number" && Number.isFinite(offset) && offset > 0
      ? Math.min(Math.floor(offset), total)
      : 0
  const slice = text.slice(start, start + cap)
  const end = start + slice.length
  const truncated = end < total
  return { slice, total, start, truncated, ...(truncated ? { nextOffset: end } : {}) }
}

/** Redirect hops a direct read follows, each re-checked against the target guard. */
const MAX_DIRECT_REDIRECTS = 5

function classifyOriginStatus(status: number, body: string): ReadFailureClass | undefined {
  if (status === 404 || status === 410) return "not-found"
  if (status === 401 || status === 407) return "auth-required"
  if (status === 403 || status === 429 || status === 503) {
    if (ANTI_BOT_MARKERS.test(body)) return "anti-bot"
    if (
      status === 403 &&
      (AUTH_GATE_PHRASES.test(body) ||
        (WEAK_PAYWALL_MARKERS.test(body) && hasAuthWallStructure(body)))
    ) {
      return "auth-required"
    }
    if (status === 429) return "anti-bot"
    return status === 403 ? "ambiguous-forbidden" : undefined
  }
  return undefined
}

interface ResolvedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
  format: FetchFormat
  directOnly: boolean
  privateTarget: boolean
}

/** Is `reader` usable on this host for this policy (ignoring the URL)? */
function readerUsable(
  reader: WebReaderId,
  deps: Pick<ReaderHostDeps, "policy" | "hostReachable" | "credentialFor">
): boolean {
  if (!deps.policy.enabled.has(reader)) return false
  if (deps.hostReachable && deps.hostReachable[reader] === false) return false
  if ((CREDENTIALED_WEB_READER_IDS as readonly string[]).includes(reader)) {
    return Boolean(deps.credentialFor?.(reader as CredentialedWebReaderId)?.trim())
  }
  return true
}

/**
 * Readers that are enabled, reachable on this host, AND have any required
 * credential. Shared by execution planning and tool-description disclosure so
 * the model is never promised an unusable reader.
 */
export function usableReaders(
  deps: Pick<ReaderHostDeps, "policy" | "hostReachable" | "credentialFor">
): WebReaderId[] {
  return [...deps.policy.enabled].filter((id) => readerUsable(id, deps))
}

/**
 * Build the ordered reader plan for a public bodyless GET. Pure, so the
 * routing decision is testable on its own.
 */
export function planReaders(
  url: string,
  request: Pick<ReadRequest, "reader" | "allowFallback">,
  deps: Pick<ReaderHostDeps, "policy" | "hostReachable" | "credentialFor">
): { plan: WebReaderId[]; strict: boolean; pinned?: WebReaderId } {
  const policy = deps.policy
  const usable = (id: WebReaderId) => readerUsable(id, deps)
  const platform = platformReaderFor(url)
  const auto: WebReaderId[] = []
  if (platform && usable(platform)) auto.push(platform)
  if (usable("direct")) auto.push("direct")
  if (policy.externalFallback) {
    for (const id of policy.externalOrder) if (usable(id)) auto.push(id)
  }

  if (request.reader) {
    const strict = request.allowFallback !== true
    const rest = auto.filter((id) => id !== request.reader)
    return { plan: [request.reader, ...(strict ? [] : rest)], strict, pinned: request.reader }
  }
  if (policy.defaultReader !== "auto") {
    const pinned = policy.defaultReader
    const strict = request.allowFallback === false
    const rest = auto.filter((id) => id !== pinned)
    return { plan: [pinned, ...(strict ? [] : rest)], strict, pinned }
  }
  return { plan: auto, strict: false }
}

/** The effective distillation question for this read, if any. */
function distillQuestion(
  prompt: string | undefined,
  mode: WebReaderDistillation
): string | undefined {
  if (prompt?.trim()) return prompt
  return mode === "off" ? undefined : resolvePrompt(READER_DISTILL_PROMPT).text
}

/**
 * The normalized representation a successful read produced, after
 * distillation and before windowing. This is what the cache stores.
 */
interface ReadRepresentation {
  ok: boolean
  status: number
  statusSource: StatusSource
  originStatus?: number
  /** Final URL when known (else requested URL). */
  url: string
  /** Original URL requested by the caller. */
  requestedUrl?: string
  /** Final URL after redirects, set when it differs from `requestedUrl`. */
  finalUrl?: string
  contentType: string
  reader: WebReaderId
  source?: string
  title?: string
  /** Extracted / distilled text (mutually exclusive with `body`). */
  text?: string
  /** Raw body for non-extracted responses. */
  body?: string
  /** Encoding of `text` / `body` (e.g. "utf-8", "windows-1252", "base64"). */
  encoding?: string
  /** Deterministic content snapshot identifier for same-version pagination. */
  snapshotId?: string
  binary?: true
  note?: string
  extraction?: string
  distilled?: boolean
  distillationCoverage?: DistillationCoverage
  warnings?: string[]
}

function shapeWindow(
  rep: ReadRepresentation,
  request: ReadRequest,
  extras: {
    cacheHit?: boolean
    cacheBypass?: string
    extraWarnings?: string[]
    attempts?: WebReaderId[]
  }
): Record<string, unknown> {
  const isText = typeof rep.text === "string"
  const defaultCap = isText ? EXTRACTED_RESULT_MAX_CHARS : RAW_RESULT_MAX_CHARS
  const requestedCap =
    typeof request.maxBytes === "number" &&
    Number.isFinite(request.maxBytes) &&
    request.maxBytes > 0
      ? Math.max(1, Math.floor(request.maxBytes))
      : undefined
  // Callers may narrow the output window, never amplify it past the shared ceiling.
  const cap = requestedCap !== undefined ? Math.min(requestedCap, defaultCap) : defaultCap
  const content = isText ? rep.text! : rep.body
  const win = content !== undefined ? windowText(content, request.offset, cap) : undefined
  const warnings = [
    ...(rep.warnings ?? []),
    ...(extras.extraWarnings ?? []),
    ...(extras.cacheBypass ? [extras.cacheBypass] : []),
  ]
  const redirected = Boolean(
    rep.finalUrl && rep.requestedUrl && !sameNormalizedUrl(rep.finalUrl, rep.requestedUrl)
  )
  return {
    ok: rep.ok,
    status: rep.status,
    url: rep.url,
    ...(redirected ? { requestedUrl: rep.requestedUrl, finalUrl: rep.finalUrl } : {}),
    contentType: rep.contentType,
    ...(rep.encoding ? { encoding: rep.encoding } : {}),
    ...(rep.source ? { source: rep.source } : {}),
    reader: rep.reader,
    statusSource: rep.statusSource,
    ...(rep.originStatus !== undefined ? { originStatus: rep.originStatus } : {}),
    ...(rep.title ? { title: rep.title } : {}),
    ...(rep.snapshotId ? { snapshotId: rep.snapshotId } : {}),
    ...(win
      ? {
          [isText ? "text" : "body"]: win.slice,
          truncated: win.truncated,
          ...(win.total > cap || win.start > 0 ? { totalLength: win.total } : {}),
          ...(win.nextOffset != null ? { nextOffset: win.nextOffset } : {}),
          readWindow: { offset: win.start, cap, unit: "characters" as const },
        }
      : {}),
    ...(rep.binary ? { binary: true as const, ...(rep.note ? { note: rep.note } : {}) } : {}),
    ...(rep.extraction ? { extraction: rep.extraction } : {}),
    ...(rep.distilled !== undefined ? { distilled: rep.distilled } : {}),
    ...(rep.distillationCoverage ? { distillationCoverage: rep.distillationCoverage } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(extras.cacheHit ? { cacheHit: true } : {}),
    ...(extras.attempts && extras.attempts.length > 1 ? { attemptedReaders: extras.attempts } : {}),
  }
}

function resolveRequest(request: ReadRequest): ResolvedRequest | ReaderFailureResult {
  if (!request.url || typeof request.url !== "string") {
    return fail("invalid-arguments", "invalid-url", "url is required")
  }
  let parsed: URL | null = null
  try {
    parsed = new URL(request.url)
  } catch {
    parsed = null
  }
  if (parsed && (parsed.username || parsed.password)) {
    return fail(
      "invalid-arguments",
      "credentialed-url",
      "URLs with embedded credentials are not fetched; remove the user:password part"
    )
  }
  const method = (request.method ?? "GET").toUpperCase()
  const headers: Record<string, string> = { ...(request.headers ?? {}) }
  const format: FetchFormat = request.format ?? "auto"
  const callerHeaders = Object.keys(headers).length > 0
  const directOnly =
    format === "raw" ||
    method !== "GET" ||
    (request.body !== undefined && request.body !== "") ||
    callerHeaders
  const privateTarget = parsed ? isPrivateOrLocalHost(parsed.hostname) : false
  return {
    url: request.url,
    method,
    headers,
    ...(request.body !== undefined ? { body: request.body } : {}),
    format,
    directOnly,
    privateTarget,
  }
}

/**
 * Perform one configured read. Returns the legacy `web_fetch` success shape
 * (plus additive metadata) or a structured {@link ReaderFailureResult}.
 */
export async function readWithPolicy(
  request: ReadRequest,
  deps: ReaderHostDeps
): Promise<Record<string, unknown> | ReaderFailureResult> {
  const resolved = resolveRequest(request)
  if ("ok" in resolved) return resolved
  const policy = deps.policy

  // Gate the FINAL outbound headers, including the host-injected User-Agent.
  const outboundHeaders =
    deps.userAgent && !resolved.headers["User-Agent"]
      ? { ...resolved.headers, "User-Agent": deps.userAgent }
      : resolved.headers
  if (!hasNoLeakingPiiDeep({ url: resolved.url, headers: outboundHeaders, body: resolved.body })) {
    return fail(
      "blocked",
      "sensitive-data",
      "web_fetch blocked: outbound request contains sensitive data"
    )
  }

  if (resolved.directOnly) {
    if (policy.distillation === "required") {
      return fail(
        "invalid-arguments",
        "conflicting-mode",
        "Required distillation is on, so raw, non-GET, header or body requests are unavailable. Change the Reader distillation setting to use raw HTTP."
      )
    }
    if (request.reader && request.reader !== "direct") {
      return fail(
        "invalid-arguments",
        "reader-not-allowed",
        `Reader "${request.reader}" cannot serve raw, non-GET, header or body requests; only the direct reader can`
      )
    }
  }

  try {
    assertFetchTargetAllowed(resolved.url, { allowPrivateHosts: deps.allowPrivateHosts })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return fail(
      "blocked",
      err instanceof FetchTargetBlockedError ? "blocked-target" : "invalid-url",
      message
    )
  }

  if (resolved.privateTarget && request.reader && request.reader !== "direct") {
    return fail(
      "blocked",
      "private-target",
      "Private and local addresses are only read directly; no external reader may receive them"
    )
  }

  // Fail closed BEFORE admission or any network / paid-reader call when
  // required distillation is on and this host has no utility model.
  if (policy.distillation === "required" && !deps.summarize) {
    return fail(
      "unsupported-host",
      "distillation-unavailable",
      "Required distillation is on but no utility model is available on this host; configure one or change the Reader distillation setting."
    )
  }

  const admission = deps.admission ?? getOperationAdmission()
  const scope = deps.scope ?? "default"
  // The whole-read deadline starts before admission: time spent queued for a
  // slot counts against the same budget.
  const deadline = createOperationDeadline(policy.timeoutMs, deps.signal)
  let release: (() => void) | undefined
  try {
    release = await admission.acquire(scope, "read", deadline.signal)
  } catch (error) {
    deadline.dispose()
    if (error instanceof OperationAdmissionError) {
      return fail("rate-limited", "admission-full", error.message)
    }
    if (deps.activeScope && deps.activeScope() !== deps.scope) {
      return fail(
        "execution-failed",
        "scope-changed",
        "Read discarded: the account, runtime or Reader settings changed during the request"
      )
    }
    return deadline.timedOut() && !deps.signal?.aborted
      ? fail(
          "execution-failed",
          "timeout",
          `web_fetch exceeded its ${Math.round(policy.timeoutMs / 1000)}s budget waiting for a slot`
        )
      : fail("execution-failed", "cancelled", "web_fetch was cancelled")
  }

  try {
    return await runRead(request, resolved, deps, deadline.signal, () => deadline.timedOut())
  } finally {
    deadline.dispose()
    release()
  }
}

async function runRead(
  request: ReadRequest,
  resolved: ResolvedRequest,
  deps: ReaderHostDeps,
  signal: AbortSignal,
  timedOut: () => boolean
): Promise<Record<string, unknown> | ReaderFailureResult> {
  const policy = deps.policy
  const scopeChanged = () => Boolean(deps.activeScope && deps.activeScope() !== deps.scope)
  const scopeChangedResult = () =>
    fail(
      "execution-failed",
      "scope-changed",
      "Read discarded: the account, runtime or Reader settings changed during the request"
    )
  const cancelledResult = (): ReaderFailureResult => {
    if (scopeChanged()) return scopeChangedResult()
    return timedOut() && !deps.signal?.aborted
      ? fail(
          "execution-failed",
          "timeout",
          `web_fetch exceeded its ${Math.round(policy.timeoutMs / 1000)}s budget`
        )
      : fail("execution-failed", "cancelled", "web_fetch was cancelled")
  }

  // Plan. Direct-only and private requests never consult remote readers.
  let plan: WebReaderId[]
  let strict = false
  let pinned: WebReaderId | undefined
  if (resolved.directOnly || resolved.privateTarget) {
    if (!readerUsable("direct", deps)) {
      return fail(
        "unsupported-host",
        "reader-unavailable",
        "This request can only be read directly, and the direct reader is disabled in Settings → Search & Reading."
      )
    }
    plan = ["direct"]
    strict = true
  } else {
    const planned = planReaders(resolved.url, request, deps)
    plan = planned.plan
    strict = planned.strict
    pinned = planned.pinned
  }
  if (pinned && !readerUsable(pinned, deps) && strict) {
    return fail(
      "unsupported-host",
      "reader-unavailable",
      `Reader "${pinned}" is not enabled, has no stored credential, or is unreachable on this host`
    )
  }
  plan = plan.filter((id, index) => (index === 0 && pinned === id ? readerUsable(id, deps) : true))
  if (plan.length === 0) {
    return fail(
      "unsupported-host",
      "reader-unavailable",
      "No reader is enabled for this request. Enable the direct reader or another reader in Settings → Search & Reading."
    )
  }

  // Cache: authority was re-evaluated above; identity carries scope + policy.
  const question = distillQuestion(request.prompt, policy.distillation)
  const cacheable = Boolean(deps.cache) && !resolved.directOnly && !resolved.privateTarget
  const cacheKey = cacheable
    ? fetchCacheKey({
        scope: deps.scope,
        url: resolved.url,
        readerRevision: `${policy.revision}|${request.reader ?? ""}|${String(request.allowFallback ?? "")}`,
        format: resolved.format,
        // The effective question and the extractor's instructions, both of
        // which may be customized (ADR-0236), so neither change is served a
        // distillation made under the other wording.
        prompt:
          question === undefined
            ? request.prompt
            : [question, deps.summarize?.instructions?.() ?? ""].join("\u0000"),
        distillation: policy.distillation,
      })
    : ""
  const isPagedContinuation =
    typeof request.offset === "number" && Number.isFinite(request.offset) && request.offset > 0
  let expiredSnapshotId: string | undefined
  if (cacheable) {
    const hit = deps.cache!.get(cacheKey) as ReadRepresentation | null
    // A hit is published under the same authority as a fresh read: not after
    // cancellation, not across a scope change, and only while the reader that
    // produced it is still enabled, credentialed and reachable here.
    if (hit && readerUsable(hit.reader, deps)) {
      if (scopeChanged()) return scopeChangedResult()
      if (signal.aborted) return cancelledResult()
      if (request.snapshotId && hit.snapshotId && hit.snapshotId !== request.snapshotId) {
        return fail(
          "execution-failed",
          "snapshot-changed",
          "The cached page snapshot does not match the requested snapshotId; re-read from offset 0 without snapshotId to view the updated page."
        )
      }
      return shapeWindow(hit, request, { cacheHit: true })
    }
    expiredSnapshotId = deps.cache!.getExpiredSnapshot?.(cacheKey)
  }

  const maxAttempts = Math.max(1, policy.maxAttempts)
  const attempted: WebReaderId[] = []
  let originFailure: { status?: number; failure: ReadFailureClass; http?: StageOutcome } | undefined
  let lastFailure: ReadFailure | undefined
  let produced: ReadContent | undefined
  let terminal: StageOutcome | undefined

  for (const reader of plan) {
    if (attempted.length >= maxAttempts) break
    if (scopeChanged()) return scopeChangedResult()
    if (signal.aborted) return cancelledResult()
    // External readers run only as the pinned reader or after an eligible failure.
    const isRemote = REMOTE_WEB_READER_IDS.includes(reader) && reader !== "fxtwitter"
    if (
      isRemote &&
      reader !== pinned &&
      attempted.length > 0 &&
      lastFailure &&
      !isFallbackEligible(lastFailure.failure)
    ) {
      break
    }
    if (!readerUsable(reader, deps)) continue
    attempted.push(reader)

    let outcome: StageOutcome
    try {
      outcome = await runStage(reader, resolved, deps, signal)
    } catch (error) {
      if (scopeChanged()) return scopeChangedResult()
      if (signal.aborted) return cancelledResult()
      if (isTimeoutLike(error)) {
        outcome = {
          kind: "failure",
          reader,
          failure: "attempt-timeout",
          detail: boundedDetail(error) || "reader attempt timed out",
        }
      } else if (isAbortLike(error) && deps.signal?.aborted) {
        return cancelledResult()
      } else if (isResponseTooLarge(error)) {
        outcome = {
          kind: "failure",
          reader,
          failure: "too-large",
          detail: error.message,
        }
      } else {
        outcome = {
          kind: "failure",
          reader,
          failure: "network",
          detail: boundedDetail(error),
        }
      }
    }

    if (outcome.kind === "content") {
      if (
        reader === "direct" &&
        outcome.text.length < MIN_LOCAL_EXTRACT &&
        plan.indexOf(reader) < plan.length - 1 &&
        !strict
      ) {
        // Thin local extraction: keep it as the fallback answer, try the next reader.
        produced = outcome
        lastFailure = {
          kind: "failure",
          reader,
          failure: "thin",
          detail: "too little readable text",
        }
        continue
      }
      if (produced && produced.text.length >= outcome.text.length) break
      produced = outcome
      break
    }
    if (outcome.kind === "failure") {
      lastFailure = outcome
      if (outcome.failure === "too-large" || outcome.failure === "unsupported-content") {
        terminal = outcome
        break
      }
      if (reader === "direct" || reader === "platform") {
        originFailure = { status: outcome.status, failure: outcome.failure }
      }
      if (strict || !isFallbackEligible(outcome.failure)) {
        terminal = outcome
        break
      }
      continue
    }
    // `http` / `binary` from direct.
    const failure = outcome.kind === "http" ? outcome.failure : "binary"
    if (outcome.kind === "binary" && !outcome.isPdf) {
      terminal = outcome
      break
    }
    if (!failure || strict || !isFallbackEligible(failure)) {
      terminal = outcome
      break
    }
    originFailure = { status: outcome.status, failure, http: outcome }
    lastFailure = {
      kind: "failure",
      reader,
      failure,
      detail: "direct read not usable",
      status: outcome.status,
    }
  }

  // Re-verify authority BEFORE distillation so an account/Host/settings change
  // during the fetch stage can never start an unauthorized utility-model call.
  if (scopeChanged()) return scopeChangedResult()
  if (signal.aborted) return cancelledResult()

  // Whenever this read distills (a `prompt`, best-effort or required), a
  // readable non-HTML body (plain text, JSON, XML, …) becomes text and goes
  // through the extractor. Required distillation never returns raw text; raw
  // requests are direct-only and never reach here with a question.
  if (
    !produced &&
    question !== undefined &&
    resolved.format !== "raw" &&
    terminal?.kind === "http" &&
    terminal.ok &&
    terminal.body.trim()
  ) {
    produced = {
      kind: "content",
      reader: "direct",
      text: terminal.body,
      contentType: terminal.contentType,
      status: terminal.status,
      statusSource: "origin",
      extraction: /json/i.test(terminal.contentType) ? "json" : "text",
      ...(terminal.finalUrl ? { finalUrl: terminal.finalUrl } : {}),
      ...(terminal.encoding ? { encoding: terminal.encoding } : {}),
    }
    terminal = undefined
  }

  let rep: ReadRepresentation | ReaderFailureResult
  if (produced) {
    rep = await finishContent(
      produced,
      resolved,
      deps,
      signal,
      question,
      originFailure?.status,
      scopeChanged,
      scopeChangedResult,
      cancelledResult
    )
  } else if (terminal || originFailure?.http) {
    rep = finishTerminal((terminal ?? originFailure!.http)!, resolved, policy.distillation)
  } else {
    rep = failureToResult(lastFailure, plan)
  }
  if (scopeChanged()) return scopeChangedResult()
  if (signal.aborted) return cancelledResult()
  if ("code" in rep) return rep

  // Compute deterministic snapshot identity for the final representation.
  const repContent = typeof rep.text === "string" ? rep.text : rep.body
  if (repContent !== undefined && !rep.snapshotId) {
    rep.snapshotId = computeSnapshotId(rep.url, repContent)
  }

  // Same-version paging check: if the caller asked for a specific snapshotId
  // OR resumed with offset > 0 after cache TTL expiry and the content changed,
  // refuse to splice a different document version at the stale offset.
  const expectedSnapshot =
    request.snapshotId ?? (isPagedContinuation ? expiredSnapshotId : undefined)
  if (expectedSnapshot && rep.snapshotId && rep.snapshotId !== expectedSnapshot) {
    return fail(
      "execution-failed",
      "snapshot-changed",
      "The page content changed since the previous read; re-read from offset 0 without snapshotId to view the updated page."
    )
  }

  // Never cache a temporarily degraded distillation (best-effort failure) under
  // the distilled cache key — once the utility model recovers, the next read
  // must retry distillation instead of serving stale undistilled text.
  const degradedDistillation = question !== undefined && rep.distilled === false
  let cacheBypass: string | undefined
  if (cacheable && rep.ok && !rep.binary && !degradedDistillation) {
    const stored = deps.cache!.set(cacheKey, rep, representationSize(rep))
    if (stored === false) {
      cacheBypass = "cache-bypass: document too large to keep; paging refetches it"
    }
  }
  const extraWarnings: string[] = []
  if (isPagedContinuation && !expectedSnapshot) {
    extraWarnings.push(
      "snapshot-unverified: cache missed while paging with offset; pass snapshotId or re-read from offset 0 to verify continuity"
    )
  }
  if (deps.transportCancels === false) {
    extraWarnings.push("transport-cancellation: this host cannot recall an in-flight request")
  }
  return shapeWindow(rep, request, {
    cacheBypass,
    extraWarnings,
    attempts: attempted,
  })
}

async function runStage(
  reader: WebReaderId,
  resolved: ResolvedRequest,
  deps: ReaderHostDeps,
  signal: AbortSignal
): Promise<StageOutcome> {
  const attemptBudget = deps.attemptBudgetMs ?? READ_ATTEMPT_BUDGET_MS
  const attempt = createAttemptSignal(signal, attemptBudget)
  const fetchImpl = deps.fetchImpl ?? fetch
  const byteCeiling = deps.byteCeiling ?? RESPONSE_BYTE_CEILING
  const runAdapter = async (): Promise<StageOutcome> => {
    let outcome: StageOutcome
    switch (reader) {
      case "direct":
        outcome = await readDirect(resolved, deps, fetchImpl, attempt.signal)
        break
      case "platform":
      case "fxtwitter": {
        // Each origin reader serves only its own sites: `platform` must never
        // reach FxTwitter for an X link (a third party the user may have
        // disabled), and neither applies to an ordinary page.
        if (platformReaderFor(resolved.url) !== reader) {
          outcome = {
            kind: "failure",
            reader,
            failure: "unavailable",
            detail: `the ${reader} reader does not handle this site`,
          }
          break
        }
        const scraped = await readPlatform(resolved.url, fetchImpl, attempt.signal, byteCeiling, {
          transportManualRedirects: deps.transportManualRedirects,
        })
        if (!scraped.ok) {
          let failure: ReadFailureClass
          if (scraped.reason === "too-large") {
            failure = "too-large"
          } else if (scraped.reason === "blocked") {
            failure = "blocked"
          } else if (scraped.reason === "unsupported-content") {
            failure = "unsupported-content"
          } else if (scraped.reason === "timeout") {
            failure = "attempt-timeout"
          } else if (scraped.reason === "network") {
            failure = "network"
          } else if (scraped.reason === "empty-content") {
            failure = "thin"
          } else if (scraped.reason === "http-error") {
            failure =
              reader === "platform"
                ? (classifyOriginStatus(scraped.status ?? 0, scraped.bodySnippet ?? "") ??
                  "network")
                : classifyVendorStatus(scraped.status)
          } else {
            failure = "unavailable"
          }
          outcome = {
            kind: "failure",
            reader,
            failure,
            detail: boundedDetail(scraped.error),
            ...(scraped.status !== undefined
              ? {
                  status: scraped.status,
                  statusSource:
                    scraped.statusSource ?? (reader === "platform" ? "origin" : "reader-service"),
                }
              : {}),
          }
          break
        }
        if (!scraped.result.markdown.trim()) {
          outcome = {
            kind: "failure",
            reader,
            failure: "thin",
            detail: "platform reader returned empty content",
            status: scraped.status,
            statusSource: scraped.statusSource,
          }
          break
        }
        outcome = {
          kind: "content",
          reader,
          source: scraped.result.source,
          text: scraped.result.markdown,
          ...(scraped.result.title ? { title: scraped.result.title } : {}),
          contentType: "text/markdown",
          status: scraped.status,
          statusSource: scraped.statusSource,
          extraction: "markdown",
          ...(scraped.finalUrl ? { finalUrl: scraped.finalUrl } : {}),
        }
        break
      }
      case "jina": {
        const jina = await readViaJina(resolved.url, fetchImpl, attempt.signal, byteCeiling, {
          transportManualRedirects: deps.transportManualRedirects,
        })
        if (!jina.ok) {
          outcome = {
            kind: "failure",
            reader,
            failure:
              jina.error === "too_large"
                ? "too-large"
                : jina.error.startsWith("blocked_redirect")
                  ? "blocked"
                  : jina.error === "unsupported_content"
                    ? "unsupported-content"
                    : jina.error === "timeout"
                      ? "attempt-timeout"
                      : jina.status === 429
                        ? "vendor-rate-limit"
                        : jina.error === "empty_content"
                          ? "thin"
                          : "vendor-error",
            detail: boundedDetail(jina.error),
            ...(jina.status !== undefined
              ? { status: jina.status, statusSource: "reader-service" as const }
              : {}),
          }
          break
        }
        if (!jina.result.markdown.trim()) {
          outcome = {
            kind: "failure",
            reader,
            failure: "thin",
            detail: "Jina returned empty content",
            status: jina.status,
            statusSource: "reader-service",
          }
          break
        }
        outcome = {
          kind: "content",
          reader,
          source: "jina",
          text: jina.result.markdown,
          ...(jina.result.title ? { title: jina.result.title } : {}),
          ...(jina.result.finalUrl ? { finalUrl: jina.result.finalUrl } : {}),
          contentType: "text/markdown",
          status: jina.status,
          statusSource: "reader-service",
          extraction: "markdown",
        }
        break
      }
      default: {
        const key = deps.credentialFor?.(reader as CredentialedWebReaderId)
        if (!key) {
          outcome = {
            kind: "failure",
            reader,
            failure: "unavailable",
            detail: "no stored credential",
          }
          break
        }
        outcome = await readWithVendor(reader as CredentialedWebReaderId, resolved.url, key, {
          signal: attempt.signal,
          attemptBudgetMs: attemptBudget,
        })
        break
      }
    }

    return outcome
  }
  try {
    const stagePromise = runAdapter()
    // Suppress unhandled rejections if the attempt budget expires before a hung adapter settles.
    stagePromise.catch(() => {})
    let onAttemptAbort: (() => void) | undefined
    const attemptAborted = new Promise<never>((_resolve, reject) => {
      onAttemptAbort = () =>
        reject(attempt.signal.reason ?? new DOMException("Aborted", "AbortError"))
      if (attempt.signal.aborted) onAttemptAbort()
      else attempt.signal.addEventListener("abort", onAttemptAbort, { once: true })
    })
    let outcome: StageOutcome
    try {
      outcome = await Promise.race([stagePromise, attemptAborted])
    } finally {
      if (onAttemptAbort) attempt.signal.removeEventListener("abort", onAttemptAbort)
    }

    // Do not accept a late adapter result after the attempt budget or operation
    // deadline / caller cancellation already fired.
    if (signal.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError")
    }
    if (attempt.timedOut()) {
      return {
        kind: "failure",
        reader,
        failure: "attempt-timeout",
        detail: "reader attempt exceeded its time budget",
      }
    }
    return outcome
  } catch (error) {
    if (signal.aborted) throw error
    // Either the attempt's own deadline or a transport timeout ⇒ eligible to fall back,
    // never misclassified as caller cancellation.
    if (attempt.timedOut() || isTimeoutLike(error)) {
      return {
        kind: "failure",
        reader,
        failure: "attempt-timeout",
        detail: boundedDetail(error) || "reader attempt timed out",
      }
    }
    if (isResponseTooLarge(error)) {
      return {
        kind: "failure",
        reader,
        failure: "too-large",
        detail: error.message,
      }
    }
    throw error
  } finally {
    attempt.dispose()
  }
}

function isStageOutcome(
  value: { response: Response; finalUrl: string } | StageOutcome
): value is StageOutcome {
  return typeof (value as { kind?: unknown }).kind === "string"
}

function blockedRedirect(detail: string): StageOutcome {
  return { kind: "failure", reader: "direct", failure: "blocked", detail: boundedDetail(detail) }
}

/** Is `url` a target this read may reach (same guard as the first hop)? */
function redirectAllowed(url: string, deps: ReaderHostDeps): boolean {
  return evaluateFetchTarget(url, { allowPrivateHosts: deps.allowPrivateHosts === true }).allowed
}

/**
 * Issue the direct request, following redirects one hop at a time so every
 * hop passes the same target guard as the first (a public URL must not
 * bounce the request onto a private or metadata address).
 *
 * Opaque browser redirects are refused rather than replayed with
 * `redirect: "follow"` — replaying would both duplicate non-idempotent POST
 * submissions and skip hop-by-hop target checks.
 */
async function fetchDirectGuarded(
  resolved: ResolvedRequest,
  headers: Record<string, string>,
  deps: ReaderHostDeps,
  fetchImpl: typeof fetch,
  signal: AbortSignal
): Promise<{ response: Response; finalUrl: string } | StageOutcome> {
  let url = resolved.url
  let method = resolved.method
  let body = resolved.body
  let hopHeaders = headers
  for (let hop = 0; ; hop++) {
    const res = await fetchImpl(url, {
      method,
      headers: hopHeaders,
      ...(body !== undefined ? { body } : {}),
      signal,
      redirect: "manual",
    })
    if (res.type === "opaqueredirect") {
      await res.body?.cancel?.().catch(() => {})
      return blockedRedirect(
        "redirect target cannot be verified on this transport (opaque redirect); request was not replayed"
      )
    }
    const location = res.status >= 300 && res.status < 400 ? res.headers?.get?.("location") : null
    if (!location) {
      if (res.url && !sameNormalizedUrl(res.url, url)) {
        if (deps.transportManualRedirects === false && deps.allowPrivateHosts !== true) {
          await res.body?.cancel?.().catch(() => {})
          return blockedRedirect(
            `transport followed redirect to ${res.url} without hop-by-hop verification`
          )
        }
        if (!redirectAllowed(res.url, deps)) {
          await res.body?.cancel?.().catch(() => {})
          return blockedRedirect(`redirected to a blocked target: ${res.url}`)
        }
        return { response: res, finalUrl: res.url }
      }
      return { response: res, finalUrl: url }
    }
    await res.body?.cancel?.().catch(() => {})
    if (hop >= MAX_DIRECT_REDIRECTS) return blockedRedirect("too many redirects")
    let next: URL
    try {
      next = new URL(location, url)
    } catch {
      return blockedRedirect("redirect to an invalid URL")
    }
    if (isCredentialedUrl(next)) {
      return blockedRedirect("redirect to a credentialed URL")
    }
    if (!redirectAllowed(next.toString(), deps)) {
      return blockedRedirect(`redirected to a blocked target: ${next.toString()}`)
    }
    // Credentials, API-key headers, Host and Referer addressed to one origin
    // never follow a redirect to another origin.
    if (next.origin !== new URL(url).origin) {
      hopHeaders = stripCrossOriginHeaders(hopHeaders)
    }
    // Fetch Standard §4.4 (HTTP-redirect fetch):
    // - 301 / 302 rewrite POST → GET (HEAD and other methods stay as-is)
    // - 303 rewrites any method other than GET / HEAD → GET
    // - 307 / 308 preserve both method and body
    if (
      ((res.status === 301 || res.status === 302) && method === "POST") ||
      (res.status === 303 && method !== "GET" && method !== "HEAD")
    ) {
      method = "GET"
      body = undefined
      hopHeaders = Object.fromEntries(
        Object.entries(hopHeaders).filter(
          ([name]) =>
            !/^(content-length|content-type|content-encoding|content-language|content-location|transfer-encoding)$/i.test(
              name
            )
        )
      )
    }
    url = next.toString()
  }
}

async function readDirect(
  resolved: ResolvedRequest,
  deps: ReaderHostDeps,
  fetchImpl: typeof fetch,
  signal: AbortSignal
): Promise<StageOutcome> {
  const headers = { ...resolved.headers }
  if (deps.userAgent && !headers["User-Agent"]) headers["User-Agent"] = deps.userAgent
  let res: Response
  let finalUrl: string
  try {
    const fetched = await fetchDirectGuarded(resolved, headers, deps, fetchImpl, signal)
    if (isStageOutcome(fetched)) return fetched
    res = fetched.response
    finalUrl = fetched.finalUrl
  } catch (error) {
    if (signal.aborted) throw error
    if (isTimeoutLike(error)) {
      return {
        kind: "failure",
        reader: "direct",
        failure: "attempt-timeout",
        detail: boundedDetail(error) || "direct request timed out",
      }
    }
    if (isAbortLike(error)) throw error
    if (isResponseTooLarge(error)) {
      return {
        kind: "failure",
        reader: "direct",
        failure: "too-large",
        detail: error.message,
      }
    }
    if (error instanceof FetchTargetBlockedError) {
      return { kind: "failure", reader: "direct", failure: "blocked", detail: boundedDetail(error) }
    }
    return { kind: "failure", reader: "direct", failure: "network", detail: boundedDetail(error) }
  }
  if (signal.aborted) {
    await res.body?.cancel?.().catch(() => {})
    throw signal.reason ?? new DOMException("Aborted", "AbortError")
  }
  const contentType = res.headers?.get?.("content-type") ?? ""
  const mayExtract = resolved.format !== "raw"

  // RFC 9110: HEAD and null-body statuses (204, 304, …) carry no body even when
  // Content-Length describes the full representation size. Return metadata as-is.
  if (isBodylessResponse(res, resolved.method)) {
    await res.body?.cancel?.().catch(() => {})
    const failure = !res.ok ? classifyOriginStatus(res.status, "") : undefined
    return {
      kind: "http",
      reader: "direct",
      ok: res.ok,
      status: res.status,
      contentType,
      body: "",
      finalUrl,
      ...(failure ? { failure } : {}),
    }
  }

  if (mayExtract && !isTextualContentType(contentType)) {
    await res.body?.cancel?.().catch(() => {})
    // Origin status first: an auth wall or a missing file served as a PDF is
    // terminal, never a document to hand to a converting reader.
    if (!res.ok) {
      const failure = classifyOriginStatus(res.status, "")
      return {
        kind: "http",
        reader: "direct",
        ok: false,
        status: res.status,
        contentType,
        body: "",
        finalUrl,
        ...(failure ? { failure } : {}),
      }
    }
    return {
      kind: "binary",
      reader: "direct",
      ok: res.ok,
      status: res.status,
      contentType,
      isPdf: looksLikePdf(contentType, finalUrl),
      finalUrl,
    }
  }

  const ceiling = deps.byteCeiling ?? RESPONSE_BYTE_CEILING
  let bytes: Uint8Array
  try {
    bytes = await readBytesBounded(res, ceiling, { method: resolved.method })
  } catch (error) {
    if (error instanceof ResponseTooLargeError) {
      return {
        kind: "failure",
        reader: "direct",
        failure: "too-large",
        detail: error.message,
        status: res.status,
        statusSource: "origin",
      }
    }
    if (!signal.aborted && isTimeoutLike(error)) {
      return {
        kind: "failure",
        reader: "direct",
        failure: "attempt-timeout",
        detail: boundedDetail(error) || "response body read timed out",
        status: res.status,
        statusSource: "origin",
      }
    }
    throw error
  }

  if (signal.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError")
  }

  // Raw mode preserves bytes losslessly: binary payloads (or invalid-UTF-8
  // payloads without a declared charset) are base64-encoded with `encoding: "base64"`
  // instead of silently inserting U+FFFD replacement characters.
  if (resolved.format === "raw") {
    if (!isTextualContentType(contentType)) {
      return {
        kind: "http",
        reader: "direct",
        ok: res.ok,
        status: res.status,
        contentType,
        body: encodeBytesBase64(bytes),
        encoding: "base64",
        binary: true,
        finalUrl,
      }
    }
    const declaredCharset = parseContentTypeCharset(contentType)
    try {
      const decoded = decodeResponseBytes(bytes, contentType, {
        fatal: true,
        sniffHtmlMeta: false,
      })
      // Empty Content-Type containing NUL bytes is binary data, not UTF-8 text.
      if (!contentType.trim() && bytes.includes(0)) {
        return {
          kind: "http",
          reader: "direct",
          ok: res.ok,
          status: res.status,
          contentType,
          body: encodeBytesBase64(bytes),
          encoding: "base64",
          binary: true,
          warnings: ["binary-body-base64-encoded"],
          finalUrl,
        }
      }
      return {
        kind: "http",
        reader: "direct",
        ok: res.ok,
        status: res.status,
        contentType,
        body: decoded.text,
        encoding: decoded.encoding,
        finalUrl,
      }
    } catch (error) {
      if (isUnsupportedCharset(error)) {
        return {
          kind: "failure",
          reader: "direct",
          failure: "unsupported-content",
          detail: error.message,
          status: res.status,
          statusSource: "origin",
        }
      }
      if (isInvalidEncodedBytes(error)) {
        if (declaredCharset) {
          return {
            kind: "failure",
            reader: "direct",
            failure: "unsupported-content",
            detail: error.message,
            status: res.status,
            statusSource: "origin",
          }
        }
        return {
          kind: "http",
          reader: "direct",
          ok: res.ok,
          status: res.status,
          contentType,
          body: encodeBytesBase64(bytes),
          encoding: "base64",
          binary: true,
          warnings: ["binary-body-base64-encoded"],
          finalUrl,
        }
      }
      throw error
    }
  }

  let raw: string
  let encoding: string | undefined
  try {
    const decoded = decodeResponseBytes(bytes, contentType, {
      fatal: false,
      sniffHtmlMeta: true,
    })
    raw = decoded.text
    encoding = decoded.declared ? decoded.encoding : undefined
  } catch (error) {
    if (isUnsupportedCharset(error)) {
      return {
        kind: "failure",
        reader: "direct",
        failure: "unsupported-content",
        detail: error.message,
        status: res.status,
        statusSource: "origin",
      }
    }
    throw error
  }

  if (!res.ok) {
    return {
      kind: "http",
      reader: "direct",
      ok: false,
      status: res.status,
      contentType,
      body: raw,
      finalUrl,
      ...(encoding ? { encoding } : {}),
      ...(classifyOriginStatus(res.status, raw)
        ? { failure: classifyOriginStatus(res.status, raw) }
        : {}),
    }
  }

  const html = isHtmlResponse(contentType, raw)
  if (mayExtract && html && raw) {
    try {
      const parsed = await parseHTML(raw, { includeLinks: false, includeImages: false })
      const text = parsed.text?.trim() ?? ""
      // A short page that is genuinely a sign-in / subscription wall is an auth
      // failure even with a 200: it is terminal, and its URL is never handed
      // to an external reader as merely "thin".
      if (isAuthWallPage(text, raw)) {
        return {
          kind: "failure",
          reader: "direct",
          failure: "auth-required",
          detail: "the page asks to sign in or subscribe",
          status: res.status,
          statusSource: "origin",
        }
      }
      if (text) {
        return {
          kind: "content",
          reader: "direct",
          text,
          ...(parsed.title ? { title: parsed.title } : {}),
          contentType,
          status: res.status,
          statusSource: "origin",
          extraction: "html",
          finalUrl,
          ...(encoding ? { encoding } : {}),
        }
      }
    } catch {
      // Malformed HTML — fall through to the raw body below.
    }
    return {
      kind: "http",
      reader: "direct",
      ok: true,
      status: res.status,
      contentType,
      body: raw,
      failure: "thin",
      finalUrl,
      ...(encoding ? { encoding } : {}),
    }
  }

  // `format: "text"` on non-HTML textual responses (JSON, plain text, source
  // code, Markdown) preserves the text verbatim instead of feeding it through
  // the HTML parser.
  if (resolved.format === "text" && raw) {
    const extraction = /json/i.test(contentType)
      ? "json"
      : /markdown/i.test(contentType)
        ? "markdown"
        : "text"
    return {
      kind: "content",
      reader: "direct",
      text: raw,
      contentType,
      status: res.status,
      statusSource: "origin",
      extraction,
      finalUrl,
      ...(encoding ? { encoding } : {}),
    }
  }

  return {
    kind: "http",
    reader: "direct",
    ok: true,
    status: res.status,
    contentType,
    body: raw,
    finalUrl,
    ...(encoding ? { encoding } : {}),
  }
}

/** Shape a content outcome: distillation per policy, status semantics. */
async function finishContent(
  content: ReadContent,
  resolved: ResolvedRequest,
  deps: ReaderHostDeps,
  signal: AbortSignal,
  question: string | undefined,
  originStatus: number | undefined,
  scopeChanged: () => boolean,
  scopeChangedResult: () => ReaderFailureResult,
  cancelledResult: () => ReaderFailureResult
): Promise<ReadRepresentation | ReaderFailureResult> {
  const mode = deps.policy.distillation
  const redirected = Boolean(content.finalUrl && !sameNormalizedUrl(content.finalUrl, resolved.url))
  const effectiveUrl = redirected ? content.finalUrl! : resolved.url
  const base: ReadRepresentation = {
    ok: true,
    status: content.status,
    statusSource: content.statusSource,
    // Only a known origin status is reported, never an invented 200.
    ...(content.statusSource === "reader-service" && originStatus !== undefined
      ? { originStatus }
      : {}),
    url: effectiveUrl,
    requestedUrl: resolved.url,
    ...(redirected ? { finalUrl: effectiveUrl } : {}),
    contentType: content.contentType,
    ...(content.encoding ? { encoding: content.encoding } : {}),
    reader: content.reader,
    ...(content.source ? { source: content.source } : {}),
    ...(content.title ? { title: content.title } : {}),
    extraction: content.extraction,
  }
  const text = content.text.trim()
  if (!question) return { ...base, text, ...(mode === "off" ? {} : { distilled: false }) }
  return distill(
    base,
    text,
    question,
    mode,
    deps,
    signal,
    scopeChanged,
    scopeChangedResult,
    cancelledResult
  )
}

async function distill(
  base: ReadRepresentation,
  text: string,
  question: string,
  mode: WebReaderDistillation,
  deps: ReaderHostDeps,
  signal: AbortSignal,
  scopeChanged: () => boolean,
  scopeChangedResult: () => ReaderFailureResult,
  cancelledResult: () => ReaderFailureResult
): Promise<ReadRepresentation | ReaderFailureResult> {
  const required = mode === "required"
  if (!text) return { ...base, text, distilled: false }
  if (scopeChanged()) return scopeChangedResult()
  if (!deps.summarize) {
    if (required) {
      return fail(
        "unsupported-host",
        "distillation-unavailable",
        "Required distillation is on but no utility model is available on this host; configure one or change the Reader distillation setting."
      )
    }
    return {
      ...base,
      text,
      distilled: false,
      warnings: ["distillation-unavailable: no utility model on this host"],
    }
  }
  try {
    const summarizePromise: Promise<{ text: string; coverage?: DistillationCoverage }> = deps
      .summarize.distillWithCoverage
      ? deps.summarize.distillWithCoverage(text, question, signal)
      : deps.summarize(text, question, signal).then((out) => ({ text: out }))
    // Suppress unhandled rejections if the signal fires before a hung model settles.
    summarizePromise.catch(() => {})
    let onSignalAbort: (() => void) | undefined
    const signalAborted = new Promise<never>((_resolve, reject) => {
      onSignalAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
      if (signal.aborted) onSignalAbort()
      else signal.addEventListener("abort", onSignalAbort, { once: true })
    })
    let result: { text: string; coverage?: DistillationCoverage }
    try {
      result = await Promise.race([summarizePromise, signalAborted])
    } finally {
      if (onSignalAbort) signal.removeEventListener("abort", onSignalAbort)
    }
    const focused = (result.text ?? "").trim()
    const coverage = result.coverage
    if (scopeChanged()) return scopeChangedResult()
    if (signal.aborted) {
      return cancelledResult()
    }
    if (focused) {
      return {
        ...base,
        text: focused,
        distilled: true,
        extraction: `${base.extraction ?? "text"}+distilled`,
        ...(coverage ? { distillationCoverage: coverage } : {}),
      }
    }
    if (required)
      return fail(
        "execution-failed",
        "distillation-failed",
        "The utility model returned no extraction"
      )
    return { ...base, text, distilled: false, warnings: ["distillation-failed: empty extraction"] }
  } catch (error) {
    if (scopeChanged()) return scopeChangedResult()
    if (signal.aborted) return cancelledResult()
    if (required) {
      return fail(
        "execution-failed",
        "distillation-failed",
        `Distillation failed: ${boundedDetail(error)}`
      )
    }
    return {
      ...base,
      text,
      distilled: false,
      warnings: [`distillation-failed: ${boundedDetail(error)}`],
    }
  }
}

/** A direct HTTP / binary outcome, or a terminal failure. */
function finishTerminal(
  outcome: StageOutcome,
  resolved: ResolvedRequest,
  mode: WebReaderDistillation
): ReadRepresentation | ReaderFailureResult {
  if (outcome.kind === "failure") {
    return failureToResult(outcome, [outcome.reader])
  }
  const redirected = Boolean(outcome.finalUrl && !sameNormalizedUrl(outcome.finalUrl, resolved.url))
  const effectiveUrl = redirected ? outcome.finalUrl! : resolved.url
  const urlFields = {
    url: effectiveUrl,
    requestedUrl: resolved.url,
    ...(redirected ? { finalUrl: effectiveUrl } : {}),
  }
  if (outcome.kind === "binary") {
    if (mode === "required") {
      return fail(
        "execution-failed",
        "unsupported-content",
        "Required distillation cannot read this binary content type"
      )
    }
    return {
      ok: outcome.ok,
      status: outcome.status,
      statusSource: "origin",
      ...urlFields,
      contentType: outcome.contentType,
      reader: "direct",
      binary: true,
      note: outcome.isPdf
        ? "PDF content was not extracted to text. Enable an external reader (Jina or a vendor reader) in Settings → Search & Reading, or fetch with format:'raw' for base64 bytes."
        : "Non-text (binary) content was not extracted. Use format:'raw' to retrieve the raw bytes encoded as base64.",
    }
  }
  if (outcome.kind === "content") {
    return {
      ok: true,
      status: outcome.status,
      statusSource: outcome.statusSource,
      ...urlFields,
      contentType: outcome.contentType,
      ...(outcome.encoding ? { encoding: outcome.encoding } : {}),
      reader: outcome.reader,
      text: outcome.text,
    }
  }
  // Direct HTTP outcome surfaced verbatim — except that required distillation
  // never hands back an undistilled body.
  if (mode === "required") {
    return {
      ok: outcome.ok,
      status: outcome.status,
      statusSource: "origin",
      ...urlFields,
      contentType: outcome.contentType,
      reader: "direct",
      distilled: false,
      warnings: ["body-withheld: required distillation does not return raw response bodies"],
    }
  }
  const warnings = [
    ...(outcome.warnings ?? []),
    ...(outcome.failure ? [`origin-${outcome.failure}`] : []),
  ]
  return {
    ok: outcome.ok,
    status: outcome.status,
    statusSource: "origin",
    ...urlFields,
    contentType: outcome.contentType,
    ...(outcome.encoding ? { encoding: outcome.encoding } : {}),
    ...(outcome.binary ? { binary: true as const } : {}),
    reader: "direct",
    body: outcome.body,
    ...(warnings.length ? { warnings } : {}),
  }
}

function failureToResult(
  failure: ReadFailure | undefined,
  plan: WebReaderId[]
): ReaderFailureResult {
  if (!failure) {
    return fail(
      "execution-failed",
      "all-readers-failed",
      `No reader produced content (tried: ${plan.join(", ")})`
    )
  }
  const tail = `${failure.reader}: ${failure.detail}`
  switch (failure.failure) {
    case "too-large":
      return fail(
        "execution-failed",
        "too-large",
        "The response exceeds the 8 MiB read limit. Fetch a narrower resource (an article URL, a page of results) or a raw range from the source."
      )
    case "blocked":
      return fail("blocked", "blocked-target", tail)
    case "not-found":
      return fail("execution-failed", "not-found", `The page was not found (${tail})`)
    case "auth-required":
      return fail(
        "execution-failed",
        "auth-required",
        `The page requires a login or subscription; readers do not use browser sessions (${tail})`
      )
    case "attempt-timeout":
      return fail("execution-failed", "timeout", `The read timed out (${tail})`)
    case "unsupported-content":
      return fail(
        "execution-failed",
        "unsupported-content",
        `Unsupported response content or encoding (${tail})`
      )
    case "invalid":
      return fail("invalid-arguments", "invalid-url", tail)
    case "unavailable":
      return fail("unsupported-host", "reader-unavailable", tail)
    default:
      return fail(
        "execution-failed",
        "all-readers-failed",
        `No reader produced content (last: ${tail})`
      )
  }
}
