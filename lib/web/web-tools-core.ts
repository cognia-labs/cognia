/**
 * Shared implementation for the first-class web tools (web_search + web_fetch).
 *
 * Shared by the promoted built-in tools and the web-tools plugin wrappers.
 * Search requires the host-owned canonical executor, so renderer and CLI hosts
 * supply settings without this module importing Zustand or duplicating policy.
 *
 * Reuses the app's existing infrastructure rather than reimplementing:
 *   - configured multi-provider web search → `lib/search/configured-search-core`
 *   - readable HTML → text extraction → `lib/document/parsers/html-parser`
 */

import type {
  SearchDepth,
  SearchProviderType,
  SearchOptions,
  SearchRecency,
  SearchResponse,
  SearchType,
  SourceVerificationSettings,
} from "@cognia/web-search/types"
import type { CredentialedWebReaderId, WebReaderId } from "@cognia/agent-config-types"
import { applySourceVerificationPolicy, verifySource } from "@cognia/web-search/source-verification"
import {
  EXTRACTOR_INPUT_MAX_CHARS,
  EXTRACTOR_OUTPUT_MAX_TOKENS,
  getOperationAdmission,
  MAX_OPERATION_ATTEMPTS,
  OperationAdmissionError,
  READ_TOTAL_BUDGET_MS,
  SEARCH_EXCERPT_MAX_CHARS,
  SEARCH_IMAGES_MAX,
  SEARCH_SNIPPET_MAX_CHARS,
  type OperationAdmission,
} from "@cognia/web-search/operation-policy"
import { isSearchCapabilityError } from "@cognia/web-search/search-type-router"
import { SearchDomainPolicyError } from "@cognia/web-search/search-service"
import { hasNoLeakingPiiDeep, redactText } from "@cognia/redact"
import type { FetchCacheLike } from "@/lib/web/fetch-cache"
import { FetchTargetBlockedError } from "@/lib/web/fetch-guard"
import {
  readWithPolicy,
  type DistillationCoverage,
  type FetchFormat,
  type FetchSummarize,
  type ReadRequest,
} from "@/lib/web/reader/configured-reader"
import type { ReaderPolicy } from "@/lib/web/reader/reader-settings"
import { UNTRUSTED_CONTENT_NOTICE } from "./untrusted-content"
import { resolvePrompt } from "@/lib/prompts/resolve"
import { definePrompt } from "@/lib/prompts/types"
import type { PluginHostToolErrorCode } from "@cognia/plugin-contract/types/plugin/plugin-host-tools"

export type {
  DistillationCoverage,
  FetchFormat,
  FetchSummarize,
} from "@/lib/web/reader/configured-reader"
export { windowText } from "@/lib/web/reader/configured-reader"

export interface WebFetchArgs {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  /** Read-window cap in CHARACTERS (legacy name kept for compatibility). */
  maxBytes?: number
  /**
   * `auto` (default) extracts readable text for HTML responses and returns the
   * raw body for everything else; `text` forces extraction; `raw` skips it and
   * is always served by the direct reader.
   */
  format?: FetchFormat
  /**
   * Query-focused extraction. When set (and a `summarize` dep is available),
   * the extracted page text is distilled to just the content relevant to this
   * question. Best-effort unless the Reader policy requires distillation.
   */
  prompt?: string
  /**
   * Read-window start (character offset) for paging through a long page. When
   * the result was `truncated`, it reports a `nextOffset`; pass it back here
   * to read the next segment — served from the cached document when resident.
   */
  offset?: number
  /** Optional snapshot identifier from a previous read to ensure same-version paging. */
  snapshotId?: string
  /** Pin one reader (`direct`, `jina`, `tavily`, …). Strict unless `allowFallback`. */
  reader?: WebReaderId
  /** `true` lets a pinned reader fall back; `false` makes the configured default strict. */
  allowFallback?: boolean
}

export interface WebSearchArgs {
  query: string
  /**
   * Preferred provider. Under the user's fallback setting another eligible
   * provider may serve the request; pass `allowFallback: false` to pin it.
   */
  provider?: SearchProviderType
  maxResults?: number
  /** Specialized search type; never silently downgraded to general search. */
  searchType?: SearchType
  /** Provider-scoped SERP engine (e.g. `bing` on SearchAPI). */
  engine?: string
  /** Time range filter for results. */
  recency?: SearchRecency
  /** Search thoroughness/depth. */
  searchDepth?: SearchDepth
  /** Restrict results to these domains (clamped within host policy). */
  includeDomains?: string[]
  /** Exclude results from these domains (unioned with host policy). */
  excludeDomains?: string[]
  /** ISO country code for localized results. */
  country?: string
  /** BCP 47 language tag for results. */
  language?: string
  /** `false` = strict pin: the named provider serves or the call fails. */
  allowFallback?: boolean
  /**
   * Ask for a bounded per-result page excerpt (characters, ≤ 2000) from
   * providers that return page content. Omitted ⇒ snippets only, and no
   * paid full-content extraction is requested.
   */
  excerptChars?: number
}

export interface WebFetchDeps {
  /** Optional User-Agent header for outbound requests. */
  userAgent?: string
  /** Injectable fetch for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch
  /**
   * Query-focused extractor built from the cheap utility model
   * (see {@link buildFetchExtractor}); absent on hosts without a usable model.
   */
  summarize?: FetchSummarize
  /** Cancels the whole read: every reader attempt, distillation and cache write. */
  signal?: AbortSignal
  /** Reader cache (host passes `getFetchCache()`). */
  cache?: FetchCacheLike
  /**
   * The configured Reader policy (`readerPolicyFromSettings`). Absent ⇒ a
   * policy derived from the legacy `jinaFallback` / `alwaysDistill` flags.
   */
  readerPolicy?: ReaderPolicy
  /** Runtime/account scope (opaque) for cache and admission isolation. */
  scope?: string
  /** Current scope at completion; a mismatch discards the read. */
  activeScope?: () => string | undefined
  /** The stored vendor credential for a vendor reader. */
  credentialFor?: (
    reader: CredentialedWebReaderId,
    options?: { advance?: boolean }
  ) => string | undefined
  /** Readers this host can physically reach (Jina needs a CORS-free transport). */
  hostReachable?: Partial<Record<WebReaderId, boolean>>
  /** False when the host transport cannot recall an in-flight request. */
  transportCancels?: boolean
  /** False when the host transport cannot follow redirects manually hop-by-hop. */
  transportManualRedirects?: boolean
  admission?: OperationAdmission
  /**
   * Legacy: enable the Jina Reader fallback. Read only when `readerPolicy` is
   * absent.
   */
  jinaFallback?: boolean
  /**
   * Allow fetching private/loopback/link-local hosts. Off by default — the
   * SSRF guard blocks them. Private targets are only ever read directly.
   */
  allowPrivateHosts?: boolean
  /**
   * Legacy: always distill. Read only when `readerPolicy` is absent, where it
   * means `required` distillation (fail closed without a utility model).
   */
  alwaysDistill?: boolean
}

/**
 * Minimal cheap-model client shape (a subset of `LlmClient` from
 * `lib/twin/distill/llm`) — declared locally so the pure core doesn't import
 * the renderer LLM stack.
 */
export interface FetchExtractorClient {
  complete(
    prompt: string,
    options?: {
      system?: string
      temperature?: number
      maxTokens?: number
      abortSignal?: AbortSignal
    }
  ): Promise<string>
}

/** Shipped system prompt for query-focused page extraction. */
export const FETCH_EXTRACT_SYSTEM_PROMPT =
  "You extract only the parts of a web page that answer the user's question. " +
  "Return the relevant facts, quotes, numbers, names, dates and URLs concisely, " +
  "preserving them verbatim. If the page does not address the question, say so " +
  "in one line. Do not add a preamble like 'Here is'. Write in the question's language."

/**
 * The extractor's instructions as a Prompt Center definition (ADR-0236).
 * Resolved synchronously from the loaded snapshot: the app loads it at
 * startup and the CLI primes it before a turn, and a web fetch runs inside a
 * turn, so the extractor never opens the account store itself.
 */
export const FETCH_EXTRACT_PROMPT = definePrompt({
  id: "knowledge.web.fetch-extract",
  contractVersion: 1,
  kind: "feature-template",
  group: "knowledge",
  operation: "replace-template",
  scopes: ["account"],
  activation: "next-operation",
  risk: "ordinary",
  hosts: ["app", "cli"],
  maxChars: 4_000,
  outputContract:
    "The trimmed reply becomes the distilled text of a web_fetch read (it is cached with the read for five minutes, keyed by these instructions); the redacted question and page text are sent as the user message.",
  consumers: ["lib/web/web-tools-core.ts"],
  defaultBody: FETCH_EXTRACT_SYSTEM_PROMPT,
})

function fetchExtractInstructions(): string {
  return resolvePrompt(FETCH_EXTRACT_PROMPT).text
}

/** Hard ceiling on page characters fed to the extractor (keeps the cheap call bounded). */
const FETCH_EXTRACT_INPUT_MAX = EXTRACTOR_INPUT_MAX_CHARS
const EXTRACT_CHUNK_TARGET_CHARS = 1_600

const QUERY_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "have",
  "what",
  "when",
  "where",
  "which",
  "who",
  "how",
  "why",
  "are",
  "was",
  "were",
  "will",
  "would",
  "could",
  "should",
  "into",
  "about",
  "page",
  "does",
  "did",
  "not",
  "can",
  "all",
  "any",
  "its",
  "their",
  "there",
  "these",
  "those",
  "only",
  "just",
  "also",
  "then",
  "than",
  "more",
  "most",
  "some",
  "such",
  "very",
  "find",
  "list",
  "show",
  "give",
  "tell",
  "summarize",
  "summary",
  "explain",
  "extract",
])

interface TextSegment {
  start: number
  end: number
  text: string
  isHeading: boolean
}

function splitStructureAwareSegments(
  text: string,
  targetChars = EXTRACT_CHUNK_TARGET_CHARS
): TextSegment[] {
  // Split at Markdown headings, fenced code blocks, and blank-line paragraph boundaries,
  // preserving exact character offsets back into the original page text.
  const blocks: Array<{ start: number; end: number; isHeading: boolean }> = []
  const lines = text.split(/(\r?\n)/)
  let pos = 0
  let inFence = false
  let blockStart = 0
  let blockIsHeading = false

  const flush = (end: number) => {
    if (end > blockStart) {
      blocks.push({ start: blockStart, end, isHeading: blockIsHeading })
    }
    blockStart = end
    blockIsHeading = false
  }

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] ?? ""
    const sep = lines[i + 1] ?? ""
    const lineStart = pos
    const lineEnd = pos + line.length + sep.length
    const trimmed = line.trim()

    if (/^```|^~~~/.test(trimmed)) {
      if (!inFence && lineStart > blockStart) flush(lineStart)
      inFence = !inFence
      if (!inFence) flush(lineEnd)
    } else if (!inFence) {
      if (/^#{1,6}\s+/.test(trimmed)) {
        flush(lineStart)
        blockStart = lineStart
        blockIsHeading = true
      } else if (trimmed === "") {
        flush(lineEnd)
      }
    }
    pos = lineEnd
  }
  flush(text.length)

  // Pack adjacent small blocks into target-sized segments and sub-split oversized blocks.
  const segments: TextSegment[] = []
  let curStart = -1
  let curEnd = 0
  let curHeading = false

  const emit = () => {
    if (curStart >= 0 && curEnd > curStart) {
      segments.push({
        start: curStart,
        end: curEnd,
        text: text.slice(curStart, curEnd),
        isHeading: curHeading,
      })
    }
    curStart = -1
    curEnd = 0
    curHeading = false
  }

  for (const block of blocks) {
    const len = block.end - block.start
    if (len > targetChars) {
      emit()
      for (let s = block.start; s < block.end; s += targetChars) {
        const e = Math.min(block.end, s + targetChars)
        segments.push({
          start: s,
          end: e,
          text: text.slice(s, e),
          isHeading: s === block.start && block.isHeading,
        })
      }
      continue
    }
    if (curStart < 0) {
      curStart = block.start
      curEnd = block.end
      curHeading = block.isHeading
    } else if (block.end - curStart <= targetChars && !block.isHeading) {
      curEnd = block.end
    } else {
      emit()
      curStart = block.start
      curEnd = block.end
      curHeading = block.isHeading
    }
  }
  emit()
  return segments
}

function extractQueryTerms(question: string): string[] {
  const terms = new Set<string>()
  const lower = question.toLowerCase()
  for (const match of lower.matchAll(/[a-z0-9_./:-]{2,}/g)) {
    const token = match[0].replace(/^[./:-]+|[./:-]+$/g, "")
    if (token.length >= 2 && !QUERY_STOPWORDS.has(token)) {
      terms.add(token)
      // Also index split sub-tokens for snake_case / kebab-case / dotted identifiers.
      if (/[_./:-]/.test(token)) {
        for (const sub of token.split(/[_./:-]+/)) {
          if (sub.length >= 2 && !QUERY_STOPWORDS.has(sub)) terms.add(sub)
        }
      }
    }
  }
  // CJK sequences + bigrams so Chinese/Japanese/Korean questions match across long pages.
  for (const match of lower.matchAll(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]{2,}/g)) {
    const seq = match[0]
    terms.add(seq)
    for (let i = 0; i < seq.length - 1 && terms.size < 64; i++) {
      terms.add(seq.slice(i, i + 2))
    }
  }
  return [...terms]
}

/**
 * Select the highest-relevance structure-aware excerpts from `text` for
 * `question` within `maxChars`, so answers located near the middle or end of
 * a long page are not silently dropped by a fixed prefix slice.
 */
export function selectRelevantPageContent(
  text: string,
  question: string,
  maxChars: number = FETCH_EXTRACT_INPUT_MAX
): { content: string; coverage: DistillationCoverage } {
  if (text.length <= maxChars) {
    return {
      content: text,
      coverage: {
        inspectedChars: text.length,
        totalChars: text.length,
        partial: false,
      },
    }
  }

  const targetChars = Math.min(EXTRACT_CHUNK_TARGET_CHARS, Math.max(200, Math.floor(maxChars / 4)))
  const segments = splitStructureAwareSegments(text, targetChars)
  if (segments.length <= 1) {
    const slice = text.slice(0, maxChars)
    return {
      content: slice,
      coverage: {
        inspectedChars: slice.length,
        totalChars: text.length,
        partial: true,
        ranges: [{ start: 0, end: slice.length }],
      },
    }
  }

  const terms = extractQueryTerms(question)
  const lowered = segments.map((s) => s.text.toLowerCase())
  const df = new Map<string, number>()
  for (const term of terms) {
    let count = 0
    for (const seg of lowered) {
      if (seg.includes(term)) count++
    }
    if (count > 0) df.set(term, count)
  }

  const scored = segments.map((seg, idx) => {
    let score = 0
    let matchedTerms = 0
    const low = lowered[idx]
    for (const term of terms) {
      const freq = df.get(term)
      if (!freq) continue
      if (low.includes(term)) {
        matchedTerms++
        const idf = Math.log(1 + segments.length / freq)
        // Exact longer/rare identifiers get higher weight.
        score += idf * (1 + Math.min(term.length, 16) / 16)
      }
    }
    if (matchedTerms > 0 && seg.isHeading) score *= 1.15
    return { idx, seg, score, matchedTerms }
  })

  const hasMatches = scored.some((s) => s.matchedTerms > 0)
  // Reserve realistic headroom for range separator banners (plus trailing omitted banner)
  // so high-scoring tail segments are never clipped by the final length cap.
  const markerReserve = 80
  const selected = new Set<number>()
  let budget = Math.max(0, maxChars - markerReserve)

  const tryPick = (idx: number): boolean => {
    if (selected.has(idx)) return true
    const cost = segments[idx].text.length + markerReserve
    if (cost > budget) return false
    selected.add(idx)
    budget -= cost
    return true
  }

  if (hasMatches) {
    // Pick highest-relevance segments first so tail/middle answers are guaranteed entry.
    const ranked = [...scored]
      .filter((s) => s.matchedTerms > 0)
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
    for (const item of ranked) {
      tryPick(item.idx)
      // Pull immediate context neighbors for top hits when budget permits.
      if (item.idx > 0 && budget > targetNeighborThreshold(maxChars)) tryPick(item.idx - 1)
      if (item.idx + 1 < segments.length && budget > targetNeighborThreshold(maxChars)) {
        tryPick(item.idx + 1)
      }
    }
    // Include opening intro context if space remains.
    tryPick(0)
  } else {
    // No lexical hits (e.g. generic "summarize this page"): sample start, middle and end
    // evenly rather than reading only the leading prefix.
    const sampleIndices = [0, segments.length - 1, Math.floor(segments.length / 2)]
    for (const idx of sampleIndices) tryPick(idx)
    const step = Math.max(1, Math.floor(segments.length / 12))
    for (let i = 0; i < segments.length && budget > markerReserve; i += step) {
      tryPick(i)
    }
  }

  // Fill remaining budget in document order if we still have substantial room.
  for (let i = 0; i < segments.length && budget > markerReserve; i++) {
    tryPick(i)
  }

  if (selected.size === 0) {
    const best = [...scored].sort((a, b) => b.score - a.score || a.idx - b.idx)[0]!
    const slice = best.seg.text.slice(0, maxChars)
    return {
      content: slice,
      coverage: {
        inspectedChars: slice.length,
        totalChars: text.length,
        partial: slice.length < text.length,
        ranges: [{ start: best.seg.start, end: best.seg.start + slice.length }],
      },
    }
  }
  const ordered = [...selected].sort((a, b) => a - b).map((i) => segments[i])
  const ranges: Array<{ start: number; end: number }> = []
  const parts: string[] = []
  let inspectedChars = 0

  for (let i = 0; i < ordered.length; i++) {
    const seg = ordered[i]
    const prev = ordered[i - 1]
    if (prev && seg.start > prev.end) {
      parts.push(`\n[... omitted chars ${prev.end}–${seg.start} ...]\n`)
    } else if (!prev && seg.start > 0) {
      parts.push(`[... omitted chars 0–${seg.start} ...]\n`)
    }
    parts.push(seg.text)
    inspectedChars += seg.text.length
    const lastRange = ranges[ranges.length - 1]
    if (lastRange && lastRange.end === seg.start) lastRange.end = seg.end
    else ranges.push({ start: seg.start, end: seg.end })
  }
  const lastSeg = ordered[ordered.length - 1]
  if (lastSeg && lastSeg.end < text.length) {
    parts.push(`\n[... omitted chars ${lastSeg.end}–${text.length} ...]`)
  }

  let content = parts.join("")
  if (content.length > maxChars) {
    content = content.slice(0, maxChars)
    inspectedChars = Math.min(inspectedChars, content.length)
  }
  return {
    content,
    coverage: {
      inspectedChars,
      totalChars: text.length,
      partial: inspectedChars < text.length,
      ranges,
    },
  }
}

function targetNeighborThreshold(maxChars: number): number {
  return Math.floor(maxChars * 0.25)
}

/**
 * Wrap a cheap-model client into a {@link FetchSummarize}. The host (renderer
 * via `buildUtilityLlmClient`, CLI via its own resolver) calls this once and
 * passes the result as `deps.summarize`.
 */
export function buildFetchExtractor(client: FetchExtractorClient): FetchSummarize {
  const runWithCoverage = async (
    text: string,
    prompt: string,
    signal?: AbortSignal
  ): Promise<{ text: string; coverage?: DistillationCoverage }> => {
    const selected = selectRelevantPageContent(text, prompt, FETCH_EXTRACT_INPUT_MAX)
    const safePrompt = redactText(prompt).redacted
    const safeText = redactText(selected.content).redacted
    const header = selected.coverage.partial
      ? `Page excerpts (${selected.coverage.inspectedChars} of ${selected.coverage.totalChars} characters selected by relevance; omitted ranges are marked):`
      : "Page content:"
    const extractionPrompt = `Question:\n${safePrompt}\n\n${header}\n${safeText}`
    const system = fetchExtractInstructions()
    if (
      !hasNoLeakingPiiDeep({
        prompt: extractionPrompt,
        system,
      })
    ) {
      throw new Error("Web extraction blocked: sensitive data remains after redaction")
    }
    const out = await client.complete(extractionPrompt, {
      system,
      temperature: 0.2,
      maxTokens: EXTRACTOR_OUTPUT_MAX_TOKENS,
      abortSignal: signal,
    })
    return {
      text: (out ?? "").trim(),
      ...(selected.coverage.partial ? { coverage: selected.coverage } : {}),
    }
  }

  const extract: FetchSummarize = async (text, prompt, signal) =>
    (await runWithCoverage(text, prompt, signal)).text
  extract.instructions = fetchExtractInstructions
  extract.distillWithCoverage = runWithCoverage
  return extract
}

/**
 * What `webSearch` needs, and nothing more.
 *
 * Provider settings, the result cache, fallback and retry counts, and query
 * optimization all moved into the canonical executor
 * (`lib/search/configured-search-core`). They are deliberately NOT re-declared
 * here: fields a host populates but this module never reads read as live
 * configuration and drift silently.
 */
export interface WebSearchDeps {
  /**
   * Host-owned canonical search policy (settings, PII, cache, fallback,
   * filtering, defaults). The host's global defaults live INSIDE the executor
   * at the lowest precedence rung; this module forwards only the caller's
   * explicit fields, so a host fallback value never masquerades as intent.
   */
  searchExecutor?: (
    query: string,
    options: SearchOptions & { provider?: SearchProviderType; allowFallback?: boolean }
  ) => Promise<SearchResponse>
  /**
   * Source-verification settings, read only for the credibility badges. The
   * executor already applied the filtering policy.
   */
  sourceVerification?: SourceVerificationSettings
  /** Cancels the search's adapter requests, retries and fallback. */
  signal?: AbortSignal
  /** Runtime/account scope for concurrency admission. */
  scope?: string
  /** Injectable concurrency admission gate; defaults to `getOperationAdmission()`. */
  admission?: OperationAdmission
}

/**
 * Classify a thrown failure for the structured `code` field.
 *
 * The SSRF guard (`assertFetchTargetAllowed`) refuses a target by throwing, so
 * without this a policy refusal would arrive indistinguishable from a DNS error
 * or a socket reset — and a caller could not tell "you may not fetch that" from
 * "that host is down". Matched on the error TYPE, not its message, so the
 * classification survives rewording and localization.
 */
function executionFailureCode(err: unknown): PluginHostToolErrorCode {
  if (err instanceof FetchTargetBlockedError) return "blocked"
  if (isSearchCapabilityError(err) || err instanceof SearchDomainPolicyError) {
    return "invalid-arguments"
  }
  return "execution-failed"
}

// Re-exported from `./untrusted-content`, which owns them so that callers
// outside the web stack (the composer's entity mentions, remote-document
// staging) can wrap text without importing the search service and the reader.
export { UNTRUSTED_CONTENT_NOTICE, wrapUntrustedContent } from "./untrusted-content"

/** The policy a host that predates `webReader` gets from its legacy flags. */
function legacyReaderPolicy(deps: WebFetchDeps): ReaderPolicy {
  const jina = deps.jinaFallback === true
  const enabled = new Set<WebReaderId>([
    "direct",
    "platform",
    "fxtwitter",
    ...(jina ? ["jina" as const] : []),
  ])
  const distillation = deps.alwaysDistill === true ? "required" : "off"
  return {
    defaultReader: "auto",
    enabled,
    externalOrder: jina ? ["jina"] : [],
    externalFallback: jina,
    distillation,
    timeoutMs: READ_TOTAL_BUDGET_MS,
    maxAttempts: MAX_OPERATION_ATTEMPTS,
    revision: `legacy|${jina ? "jina" : ""}|${distillation}`,
  }
}

/**
 * Read a URL through the configured Reader and return readable content for
 * the model. See `lib/web/reader/configured-reader.ts` for routing, status and
 * distillation semantics. The success payload carries one `untrustedNotice`.
 */
export async function webFetch(args: WebFetchArgs, deps: WebFetchDeps = {}): Promise<unknown> {
  const request: ReadRequest = { ...args }
  const result = await readWithPolicy(request, {
    policy: deps.readerPolicy ?? legacyReaderPolicy(deps),
    fetchImpl: deps.fetchImpl,
    userAgent: deps.userAgent,
    summarize: deps.summarize,
    signal: deps.signal,
    cache: deps.cache,
    scope: deps.scope,
    activeScope: deps.activeScope,
    allowPrivateHosts: deps.allowPrivateHosts,
    credentialFor: deps.credentialFor,
    hostReachable: deps.hostReachable,
    transportCancels: deps.transportCancels,
    transportManualRedirects: deps.transportManualRedirects,
    admission: deps.admission,
  })
  // One frame for the whole payload, exactly as `shapeSearchResponse` does it.
  // A structured failure carries no external text, so it needs none.
  if (typeof (result as { status?: unknown }).status === "number") {
    return { ...result, untrustedNotice: UNTRUSTED_CONTENT_NOTICE }
  }
  return result
}

/** Cap `text` at `cap` characters, reporting whether it was cut. */
function bounded(text: unknown, cap: number): { text: string; truncated: boolean } | undefined {
  if (typeof text !== "string") return undefined
  return text.length > cap
    ? { text: text.slice(0, cap) + "…", truncated: true }
    : { text, truncated: false }
}

/**
 * Map a policy-filtered `SearchResponse` into the compact, token-bounded tool
 * result. The executor already applied verification and domain policy
 * (including on cache hits); this only shapes, badges and bounds.
 */
function shapeSearchResponse(
  query: string,
  response: SearchResponse,
  sv: SourceVerificationSettings | undefined,
  excerptChars: number | undefined
): unknown {
  const withBadges = Boolean(sv?.enabled && sv.showVerificationBadges)
  // Defense in depth for executors other than the canonical one: re-apply
  // the verification filter (idempotent) and, if it removes a grounding
  // result, drop the answer it may cite.
  const verified = applySourceVerificationPolicy(response.results, sv)
  const answer = verified.length === response.results.length ? (response.answer ?? null) : null
  const images = (response.images ?? []).slice(0, SEARCH_IMAGES_MAX).map((image) => ({
    url: image.url,
    ...(image.thumbnailUrl ? { thumbnailUrl: image.thumbnailUrl } : {}),
    ...(image.title ? { title: image.title } : {}),
    ...(typeof image.width === "number" ? { width: image.width } : {}),
    ...(typeof image.height === "number" ? { height: image.height } : {}),
  }))
  const diagnostics = response.diagnostics
  return {
    ok: true as const,
    query,
    provider: response.provider,
    // One frame for the whole payload instead of one per field.
    untrustedNotice: UNTRUSTED_CONTENT_NOTICE,
    answer,
    ...(response.searchType ? { searchType: response.searchType } : {}),
    ...(response.engine ? { engine: response.engine } : {}),
    // Structured results only. Each snippet is capped (and says so) so a
    // chatty provider can't blow up the tool-result token cost; the model can
    // `web_fetch` a result URL when it needs the full page.
    results: verified.map((r) => {
      const snippet = bounded(r.content, SEARCH_SNIPPET_MAX_CHARS)
      const excerpt = excerptChars ? bounded(r.rawContent, excerptChars) : undefined
      return {
        title: r.title,
        url: r.url,
        content: snippet?.text ?? r.content,
        ...(snippet?.truncated ? { truncated: true } : {}),
        ...(excerpt
          ? { excerpt: excerpt.text, ...(excerpt.truncated ? { excerptTruncated: true } : {}) }
          : {}),
        score: r.score,
        ...(r.publishedDate ? { publishedDate: r.publishedDate } : {}),
        ...(withBadges
          ? {
              credibility: verifySource(r.url, { trustedDomains: sv?.trustedDomains })
                .credibilityLevel,
            }
          : {}),
      }
    }),
    ...(images.length > 0 ? { images } : {}),
    ...(response.images && response.images.length > SEARCH_IMAGES_MAX
      ? { imagesTruncated: true }
      : {}),
    ...(diagnostics?.answerCleared || (response.answer && answer === null)
      ? { answerCleared: diagnostics?.answerCleared ?? "policy-filtered" }
      : {}),
    ...(diagnostics?.degradedControls?.length
      ? { degradedControls: diagnostics.degradedControls }
      : {}),
    // Credibility badges are a domain heuristic, not fact verification.
    ...(withBadges ? { credibilityBasis: "domain-heuristic" } : {}),
  }
}

const VALID_SEARCH_TYPES = new Set<SearchType>(["general", "news", "academic", "images", "videos"])
const VALID_SEARCH_RECENCIES = new Set<SearchRecency>(["day", "week", "month", "year", "any"])
const VALID_SEARCH_DEPTHS = new Set<SearchDepth>(["basic", "advanced", "deep"])

/** Multi-provider web search over the user's configured providers. */
export async function webSearch(args: WebSearchArgs, deps: WebSearchDeps = {}): Promise<unknown> {
  const rawQuery = typeof args.query === "string" ? args.query.trim() : ""
  if (!rawQuery) {
    return { ok: false as const, code: "invalid-arguments" as const, error: "query is required" }
  }
  if (args.searchType !== undefined && !VALID_SEARCH_TYPES.has(args.searchType)) {
    return {
      ok: false as const,
      code: "invalid-arguments" as const,
      error: `Invalid searchType "${String(args.searchType)}"`,
    }
  }
  if (args.recency !== undefined && !VALID_SEARCH_RECENCIES.has(args.recency)) {
    return {
      ok: false as const,
      code: "invalid-arguments" as const,
      error: `Invalid recency "${String(args.recency)}"`,
    }
  }
  if (args.searchDepth !== undefined && !VALID_SEARCH_DEPTHS.has(args.searchDepth)) {
    return {
      ok: false as const,
      code: "invalid-arguments" as const,
      error: `Invalid searchDepth "${String(args.searchDepth)}"`,
    }
  }
  if (!deps.searchExecutor) {
    return {
      ok: false as const,
      code: "no-search-provider" as const,
      error:
        "No web search provider is configured. Enable one and add its API key in Settings → Search.",
    }
  }
  const excerptChars =
    typeof args.excerptChars === "number" && args.excerptChars > 0
      ? Math.min(Math.floor(args.excerptChars), SEARCH_EXCERPT_MAX_CHARS)
      : undefined
  const stringList = (value: unknown): string[] | undefined =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : undefined
  const includeDomains = stringList(args.includeDomains)
  const excludeDomains = stringList(args.excludeDomains)
  const admission = deps.admission ?? getOperationAdmission()
  let release: (() => void) | undefined
  try {
    release = await admission.acquire(deps.scope ?? "default", "search", deps.signal)
    // Only the caller's EXPLICIT fields travel as overrides. Host defaults
    // (max results, type, depth, …) are folded in by the executor at the
    // lowest rung, beneath each provider's own defaults.
    const response = await deps.searchExecutor(rawQuery, {
      ...(args.provider ? { provider: args.provider } : {}),
      ...(typeof args.maxResults === "number" ? { maxResults: args.maxResults } : {}),
      ...(args.searchType ? { searchType: args.searchType } : {}),
      ...(args.engine ? { engine: args.engine } : {}),
      ...(args.recency ? { recency: args.recency } : {}),
      ...(args.searchDepth ? { searchDepth: args.searchDepth } : {}),
      ...(includeDomains?.length ? { includeDomains } : {}),
      ...(excludeDomains?.length ? { excludeDomains } : {}),
      ...(typeof args.country === "string" && args.country.trim()
        ? { country: args.country.trim() }
        : {}),
      ...(typeof args.language === "string" && args.language.trim()
        ? { language: args.language.trim() }
        : {}),
      ...(args.allowFallback === false ? { allowFallback: false } : {}),
      // Snippet-only results never request paid full-content extraction.
      includeRawContent: excerptChars ? "text" : false,
      ...(deps.signal ? { signal: deps.signal } : {}),
    })
    return shapeSearchResponse(
      response.query || rawQuery,
      response,
      deps.sourceVerification,
      excerptChars
    )
  } catch (err) {
    if (err instanceof OperationAdmissionError) {
      return {
        ok: false as const,
        code: "rate-limited" as const,
        error: err.message,
      }
    }
    return {
      ok: false as const,
      code: executionFailureCode(err),
      error: err instanceof Error ? err.message : String(err),
      ...(isSearchCapabilityError(err) ? { reason: err.reason } : {}),
      ...(err instanceof SearchDomainPolicyError ? { reason: "domain-policy-conflict" } : {}),
    }
  } finally {
    release?.()
  }
}
