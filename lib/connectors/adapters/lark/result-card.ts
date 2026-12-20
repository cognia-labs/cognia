/**
 * Lark "result card" builder — the completed ai-run answer surface.
 *
 * The completed answer as a Card 2.0 result card (`segmentToLarkBody`
 * would otherwise send a bare markdown block): no header when it succeeded,
 * a coloured one when it failed or stopped, an optional quote of the
 * triggering message, the answer, and one grey footer line. Its words follow
 * the reader's language (`locale`), Chinese when that is unknown:
 *
 *   {schema:"2.0", config:{update_multi, summary, width_mode?}, header?,
 *    body:{elements:[ quote?, answer…, img…, footer? ]}}
 *
 * Design notes:
 *   - The answer is model-authored markdown rendered VERBATIM (Lark card
 *     markdown accepts standard syntax incl. `>` blockquotes) — the only
 *     sanitisation is neutralising `<at ` sequences so model text cannot
 *     mass-ping a chat.
 *   - `![](url)` spans become real `{tag:"img"}` elements IN PLACE. Lark
 *     `img_key` accepts only uploaded keys, never a URL — the raw URL/path
 *     rides in `img_key` as a placeholder and `resolveLarkMediaKeys`
 *     (upload.ts) swaps it for the real `image_key`, degrading to a link
 *     or dropping the element when the source can never upload.
 *   - The card is a `{type:"card"}` segment; `isLarkCardPayload` passes the
 *     `schema:"2.0"` payload through verbatim — but ONLY for a standalone
 *     segment. The multi-segment combiner would merge it into another
 *     interactive body as a "[card]" placeholder, so the runtime enqueues
 *     the card as its own request (the shape every existing card reply
 *     already uses).
 *
 * Connector-side strings are inline literals in both languages — no next-intl
 * here (same convention as `buildToolApprovalSurface`).
 */

import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import { hasNoLeakingPii, normalizeForRedaction } from "@cognia/redact"
import {
  normalizeLarkCardPresentation,
  larkCardBodyStyle,
  larkCardHeaderTheme,
  larkCardConfigStyle,
  larkCardMarkdownStyle,
  larkCardHeaderExtras,
} from "./card-presentation"
import {
  LARK_ICON,
  escapeLarkCardText,
  larkButton,
  larkCallout,
  larkCardHeader,
  larkCollapsiblePanel,
  larkNote,
  larkSidebarUrl,
  larkToneTemplate,
  type LarkCardTone,
  type LarkIcon,
} from "./card-kit"

export type LarkResultCardStatus = "done" | "error" | "interrupted"

export interface LarkResultCardRecovery {
  /** Failure classification to pick contextual header tag and primary recovery action. */
  kind?: "execution" | "interrupted"
  /** Optional short badge rendered in the header (overrides the elapsed tag when present). */
  tag?: string
  /** Callback payload for retrying the failed/stopped run via Cognia's run_control retry engine. */
  retryValue?: Record<string, unknown>
  /** Callback payload for starting a clean session (`/new`). */
  newSessionValue?: Record<string, unknown>
  /** Technical diagnostics folded inside a collapsed disclosure (`run_id`, `status`, …); PII-gated. */
  diagnostics?: string
}

export interface LarkResultCardInput {
  /** Final answer markdown (model-authored; rendered verbatim, not escaped). */
  answer: string
  status: LarkResultCardStatus
  /** Triggering user message snippet; renders as a `> 回复：…` blockquote. */
  quote?: string
  /** Turn wall-clock time; footer's elapsed readout. */
  elapsedMs?: number
  /** Lark open_id (`ou_…`) of the person who asked; footer's `<at id=…>`. */
  initiatorOpenId?: string
  /** Absolute web URL to the run detail page. */
  detailsUrl?: string
  presentation?: unknown
  /** The reader's language (`larkReplyLocale`); Chinese when unknown. */
  locale?: string
  /** Optional scheduled task attribution rendered quietly above the footer. */
  scheduledTaskSource?: { label: string; url?: string }
  /** Pre-rendered Mermaid diagram image keys/data-URLs keyed by 0-based mermaid block index. */
  mermaidImages?: Record<number, string>
  /** Optional multi-page answer pagination bar (prev/next callbacks). */
  pagination?: {
    page: number
    totalPages: number
    prevValue?: Record<string, unknown>
    nextValue?: Record<string, unknown>
  }
  /** Optional lightweight 👍/👎 micro-feedback controls in the result footer. */
  feedback?: {
    token: string
    positiveCount?: number
    negativeCount?: number
  }
  /** Optional platform-aligned recovery actions & diagnostics for failed/interrupted replies. */
  recovery?: LarkResultCardRecovery
}

/** Lark markdown elements silently truncate oversized content; stay well under. */
const ANSWER_ELEMENT_LIMIT = 3000
/** Quote line clamp — a gist of the triggering message, not the message. */
const QUOTE_LIMIT = 120
/** Card `config.summary` is the chat-list / push-notification preview text. */
const SUMMARY_LIMIT = 60
/** Lark open_id shape — anything else can never be an `<at id>` target. */
const OPEN_ID_PATTERN = /^ou_[A-Za-z0-9]+$/
/** Details links render only for real web URLs (`buildRunDetailsUrl` emits http/https). */
const WEB_URL_PATTERN = /^https?:\/\//
/** `![alt](url)` spans inside the answer markdown. */
const IMAGE_SPAN_PATTERN = /!\[([^\]]*)\]\(([^)\n]+)\)/g
/** File-path-ish image sources: an image extension implies a path. */
const IMAGE_EXTENSION_PATTERN = /\.(?:png|jpe?g|gif|webp|bmp)(?:[?#].*)?$/i
/** A real `<at` mention opener — `<at ` / `<at>` / `<at=`; `<attach` is safe. */
const MENTION_OPENER_PATTERN = /<at\b/gi
/** Zero-width space — breaks the `<at` token without a visible glyph. */
const ZWSP = "\u200B"

/** The card's words, in the reader's language. */
const RESULT_TEXT = {
  zh: {
    error: "出错了",
    interrupted: "任务已停止",
    reply: "回复",
    quote: "回复：",
    details: "查看详情",
    elapsed: (seconds: string) => `用时 ${seconds}s`,
    interruptedNote: "已被中断",
  },
  en: {
    error: "Something went wrong",
    interrupted: "Stopped",
    reply: "Reply",
    quote: "Re: ",
    details: "Details",
    elapsed: (seconds: string) => `Elapsed ${seconds}s`,
    interruptedNote: "Interrupted",
  },
} as const

type ResultText = (typeof RESULT_TEXT)["zh" | "en"]

function resultText(locale: string | undefined): ResultText {
  return locale && !locale.toLowerCase().startsWith("zh") ? RESULT_TEXT.en : RESULT_TEXT.zh
}

const HEADER_BY_STATUS: Record<
  Exclude<LarkResultCardStatus, "done">,
  { title: (text: ResultText) => string; tone: LarkCardTone; icon: LarkIcon }
> = {
  error: { title: (text) => text.error, tone: "danger", icon: LARK_ICON.error },
  interrupted: { title: (text) => text.interrupted, tone: "warning", icon: LARK_ICON.stop },
}

/**
 * Neutralise `<at ` sequences so model-authored text cannot mass-ping the
 * chat — a zero-width space inside the token keeps it readable but inert.
 * Nothing else is escaped: the answer is model markdown rendered verbatim.
 */
function neutralizeMentions(text: string): string {
  return text.replace(MENTION_OPENER_PATTERN, `<${ZWSP}at`)
}

const MAX_RESULT_MARKDOWN_TABLES = 5

function isMarkdownTableDelimiter(line: string): boolean {
  const normalized = line.trim().replace(/^\|/, "").replace(/\|$/, "")
  const cells = normalized.split("|").map((cell) => cell.trim())
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell))
}

/**
 * Feishu Card 2.0 rejects cards carrying more than 5 Markdown tables. Keep the
 * first 5 tables intact and soften extra delimiter rows so content survives.
 */
function guardMarkdownTableLimit(markdown: string): string {
  const lines = markdown.split("\n")
  let fence: { marker: string; len: number } | null = null
  let tables = 0
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i] ?? ""
    const fenceMatch = /^\s*(\`{3,}|~{3,})(.*)$/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]!
      const len = fenceMatch[1].length
      if (!fence) fence = { marker, len }
      else if (fence.marker === marker && len >= fence.len && !fenceMatch[2].trim()) fence = null
      continue
    }
    if (fence) continue
    const next = lines[i + 1] ?? ""
    if (line.includes("|") && !isMarkdownTableDelimiter(line) && isMarkdownTableDelimiter(next)) {
      tables += 1
      if (tables > MAX_RESULT_MARKDOWN_TABLES) {
        lines[i + 1] = ""
      }
    }
  }
  return lines.join("\n")
}

/**
 * One-line escaped quote for the `> 回复：…` element. Whitespace collapses
 * (the blockquote is a single-line gist), the result clamps to 120 chars,
 * and `&`/`<`/`>` escape to entities so the quoted text cannot break out
 * of the blockquote or mint a real `<at>` mention.
 */
function sanitizeQuote(quote: string): string {
  const flat = quote.replace(/\s+/g, " ").trim()
  const clamped = flat.length > QUOTE_LIMIT ? `${flat.slice(0, QUOTE_LIMIT - 1)}…` : flat
  return clamped.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

/**
 * Whether an `![](url)` target can become a real card image. Remote
 * http(s) URLs and `data:image/` inline bytes upload through the media
 * pre-pass; local/relative file paths (absolute `/…`, `./…`, `~/…`, or a
 * bare image-extensioned name like `chart.png`) are emitted too — the
 * pre-pass drops them since there is no linkable form to fall back to.
 * Anything else (`ftp://`, bare text, …) stays literal markdown.
 */
function isCardImageSource(url: string): boolean {
  return (
    /^https?:\/\//i.test(url) ||
    /^data:image\//i.test(url) ||
    /^img_[A-Za-z0-9_-]+$/.test(url) ||
    url.startsWith("/") ||
    url.startsWith("./") ||
    url.startsWith("~/") ||
    IMAGE_EXTENSION_PATTERN.test(url)
  )
}

/** Markdown image span with an optional ` "title"` tail stripped off the URL. */
function imageTarget(raw: string): string {
  const trimmed = raw.trim()
  const titled = trimmed.match(/^(\S+)\s+["'][^"']*["']$/)
  return titled ? titled[1] : trimmed
}

type AnswerPart = { kind: "md"; text: string } | { kind: "img"; url: string; alt: string }

/** Split the answer into text runs and image markers, preserving order. */
function tokenizeAnswer(answer: string): AnswerPart[] {
  const parts: AnswerPart[] = []
  let cursor = 0
  for (const match of answer.matchAll(IMAGE_SPAN_PATTERN)) {
    const url = imageTarget(match[2])
    if (!isCardImageSource(url)) continue
    if (match.index > cursor) parts.push({ kind: "md", text: answer.slice(cursor, match.index) })
    parts.push({ kind: "img", url, alt: match[1] })
    cursor = match.index + match[0].length
  }
  if (cursor < answer.length) parts.push({ kind: "md", text: answer.slice(cursor) })
  return parts
}

/**
 * Greedy packer: split markdown into ≤ `limit` chunks at blank-line
 * boundaries (each element reads as its own paragraph block anyway).
 * Oversized single paragraphs fall back to line boundaries, and only a
 * single unbreakable line is hard-cut at the limit.
 */
function splitMarkdownChunks(text: string, limit = ANSWER_ELEMENT_LIMIT): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let current = ""
  const flush = () => {
    if (current) chunks.push(current)
    current = ""
  }
  for (const paragraph of text.split(/\n{2,}/)) {
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph
    if (candidate.length <= limit) {
      current = candidate
      continue
    }
    flush()
    if (paragraph.length <= limit) {
      current = paragraph
      continue
    }
    // Oversized paragraph — pack by single line breaks before hard-cutting.
    for (let line of paragraph.split("\n")) {
      const candidateLine = current ? `${current}\n${line}` : line
      if (candidateLine.length <= limit) {
        current = candidateLine
        continue
      }
      flush()
      while (line.length > limit) {
        chunks.push(line.slice(0, limit))
        line = line.slice(limit)
      }
      current = line
    }
  }
  flush()
  return chunks
}

/** Push-notification / chat-list preview: the first ~60 chars of the answer. */
function summaryContent(answer: string, status: LarkResultCardStatus, text: ResultText): string {
  const preview = answer.trim().slice(0, SUMMARY_LIMIT)
  return (
    preview || (status === "done" ? text.reply : status === "error" ? text.error : text.interrupted)
  )
}

/**
 * One quiet line under the answer: who asked (groups only), time, details.
 * Each part carries its own colour: a mention inside a `<font>` would not
 * render as one, and the red interrupted mark must not nest in the grey.
 */
function footerElements(input: LarkResultCardInput, text: ResultText): Record<string, unknown>[] {
  const grey = (content: string) => `<font color='grey'>${content}</font>`
  const out: Record<string, unknown>[] = []
  if (input.scheduledTaskSource?.label?.trim()) {
    const label = escapeLarkCardText(input.scheduledTaskSource.label.trim())
    const zh = !input.locale || input.locale.toLowerCase().startsWith("zh")
    const prefix = zh ? "消息来自定时任务" : "From scheduled task"
    const sourceText =
      input.scheduledTaskSource.url && WEB_URL_PATTERN.test(input.scheduledTaskSource.url)
        ? `${grey(`${prefix} · `)}[${label}](${larkSidebarUrl(input.scheduledTaskSource.url)})`
        : grey(`${prefix} · ${label}`)
    out.push({
      tag: "markdown",
      element_id: "scheduled_source",
      content: sourceText,
      text_size: "notation",
    })
  }
  const hasInitiator = Boolean(input.initiatorOpenId && OPEN_ID_PATTERN.test(input.initiatorOpenId))
  const rightParts: string[] = []
  if (input.elapsedMs !== undefined && Number.isFinite(input.elapsedMs)) {
    rightParts.push(grey(text.elapsed((input.elapsedMs / 1000).toFixed(1))))
  }
  if (input.detailsUrl && WEB_URL_PATTERN.test(input.detailsUrl)) {
    rightParts.push(`[${text.details}](${larkSidebarUrl(input.detailsUrl)})`)
  }
  if (input.status === "interrupted") {
    rightParts.push(`<font color='red'>${text.interruptedNote}</font>`)
  }
  if (!hasInitiator && rightParts.length === 0) return out

  out.push({ tag: "hr", margin: "2px 0 -2px 0" })
  if (hasInitiator && rightParts.length > 0) {
    out.push({
      tag: "column_set",
      element_id: "footer_row",
      flex_mode: "none",
      horizontal_spacing: "8px",
      margin: "-2px 0 -4px 0",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          elements: [
            {
              tag: "markdown",
              element_id: "footer",
              content: `<at id=${input.initiatorOpenId}></at>`,
              text_size: "notation",
            },
          ],
        },
        {
          tag: "column",
          width: "auto",
          horizontal_align: "right",
          vertical_align: "center",
          elements: [
            {
              tag: "markdown",
              element_id: "footer_meta",
              content: rightParts.join(grey(" · ")),
              text_size: "notation",
              text_align: "right",
            },
          ],
        },
      ],
    })
    return out
  }

  out.push({
    tag: "markdown",
    element_id: "footer",
    content: hasInitiator ? `<at id=${input.initiatorOpenId}></at>` : rightParts.join(grey(" · ")),
    text_size: "notation",
    margin: "-2px 0 -4px 0",
  })
  return out
}

/**
 * Build the Card 2.0 result card payload.
 *
 * `done` omits the header entirely (the terminal card needs no state
 * banner); `error` and `interrupted` carry a coloured title bar. Every
 * status uses the selected presentation width.
 */
const MERMAID_FENCE_RE = /```mermaid\s*\n([\s\S]*?)\n```/gi

/** Extract fenced `mermaid` code blocks in document order for async pre-rendering. */
export function extractMermaidBlockCodes(markdown: string): string[] {
  const out: string[] = []
  MERMAID_FENCE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = MERMAID_FENCE_RE.exec(markdown)) !== null) {
    out.push(match[1] ?? "")
  }
  return out
}

function replaceMermaidWithImages(answer: string, mermaidImages?: Record<number, string>): string {
  if (!mermaidImages || Object.keys(mermaidImages).length === 0) return answer
  let idx = 0
  return answer.replace(MERMAID_FENCE_RE, (full) => {
    const key = mermaidImages[idx]
    idx += 1
    if (!key) return full
    return `\n![Mermaid diagram](${key})\n`
  })
}

function paginationElement(
  pagination: NonNullable<LarkResultCardInput["pagination"]>,
  locale?: string
): Record<string, unknown> {
  const zh = !locale || locale.toLowerCase().startsWith("zh")
  // Always keep 3 symmetric columns (weight:1 left | auto center | weight:1 right)
  // so the page counter stays dead-center on Page 1 and the last page.
  const hasPrev = pagination.page > 1 && Boolean(pagination.prevValue)
  const hasNext = pagination.page < pagination.totalPages && Boolean(pagination.nextValue)
  return {
    tag: "column_set",
    element_id: "answer_pagination",
    flex_mode: "none",
    horizontal_spacing: "4px",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        horizontal_align: "left",
        vertical_align: "center",
        elements: hasPrev
          ? [
              larkButton({
                text: zh ? "上一页" : "Prev",
                type: "text",
                size: "small",
                icon: LARK_ICON.left,
                behaviors: [{ type: "callback", value: pagination.prevValue! }],
              }),
            ]
          : [],
      },
      {
        tag: "column",
        width: "auto",
        horizontal_align: "center",
        vertical_align: "center",
        elements: [
          {
            tag: "div",
            text: {
              tag: "plain_text",
              content: zh
                ? `第 ${pagination.page} / ${pagination.totalPages} 页`
                : `Page ${pagination.page} / ${pagination.totalPages}`,
              text_size: "notation",
              text_color: "grey",
            },
          },
        ],
      },
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        horizontal_align: "right",
        vertical_align: "center",
        elements: hasNext
          ? [
              larkButton({
                text: zh ? "下一页" : "Next",
                type: "text",
                size: "small",
                icon: LARK_ICON.right,
                behaviors: [{ type: "callback", value: pagination.nextValue! }],
              }),
            ]
          : [],
      },
    ],
  }
}

function recoveryElements(
  status: Exclude<LarkResultCardStatus, "done">,
  recovery: LarkResultCardRecovery,
  locale?: string
): Record<string, unknown>[] {
  const zh = !locale || locale.toLowerCase().startsWith("zh")
  const kind = recovery.kind ?? (status === "interrupted" ? "interrupted" : "execution")
  const buttons: Record<string, unknown>[] = []

  if (recovery.retryValue) {
    buttons.push(
      larkButton({
        text: kind === "interrupted" ? (zh ? "重新执行" : "Run again") : zh ? "重试" : "Retry",
        type: "primary_filled",
        size: "small",
        icon: LARK_ICON.refresh,
        behaviors: [{ type: "callback", value: recovery.retryValue }],
      })
    )
  }
  if (recovery.newSessionValue) {
    buttons.push(
      larkButton({
        text: zh ? "开启新会话" : "New session",
        type: buttons.length === 0 ? "primary_filled" : "default",
        size: "small",
        icon: LARK_ICON.add,
        behaviors: [{ type: "callback", value: recovery.newSessionValue }],
      })
    )
  }

  const out: Record<string, unknown>[] = []
  if (buttons.length > 0) {
    out.push({
      tag: "column_set",
      element_id: "recovery_actions",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: buttons.map((btn) => ({
        tag: "column",
        width: "auto",
        vertical_align: "center",
        elements: [btn],
      })),
    })
  }
  const diag = recovery.diagnostics?.trim()
  if (diag && hasNoLeakingPii(normalizeForRedaction(diag))) {
    const safeDiag = diag
      .slice(0, 1200)
      .replace(/```/g, "'''")
      .replace(MENTION_OPENER_PATTERN, `<${ZWSP}at`)
    out.push(
      larkCollapsiblePanel({
        title: zh ? "查看诊断信息" : "Diagnostics",
        expanded: false,
        borderless: true,
        backgroundColor: "grey-50",
        elements: [
          {
            tag: "markdown",
            content: `\`\`\`\n${safeDiag}\n\`\`\``,
            text_size: "notation",
          },
        ],
      })
    )
  }
  return out
}

/**
 * Compact in-place settled state after a user clicks Retry on a failed or
 * stopped result card. Replaces the buttons immediately so duplicate clicks
 * cannot accumulate while the replacement run streams below.
 */
export function buildLarkRetriedResultCard(locale?: string): Record<string, unknown> {
  const zh = !locale || locale.toLowerCase().startsWith("zh")
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "compact",
      summary: { content: zh ? "已提交重试" : "Retry submitted" },
    },
    body: {
      padding: "12px 14px",
      vertical_spacing: "4px",
      elements: [
        {
          tag: "markdown",
          content: zh ? "**已提交重试**" : "**Retry submitted**",
          icon: { tag: "standard_icon", token: LARK_ICON.refresh, color: "blue" },
        },
        larkNote(
          zh
            ? "新的执行任务已入队，请查看下方最新进度卡。"
            : "A replacement run has been queued — watch the new progress card below."
        ),
      ],
    },
  }
}

export function buildLarkRetriedResultSegment(locale?: string): MessageSegment {
  return {
    type: "card",
    card: { kind: "lark", payload: buildLarkRetriedResultCard(locale) },
  }
}

const LATE_DELIVERY_PREFIX_RE =
  /^(?:_延迟送达\s*——\s*原定\s*([^_\n]+?)。_|_Delayed\s*—\s*scheduled for\s*([^_\n]+?)\._)\s*\n+/

export function buildLarkResultCard(input: LarkResultCardInput): Record<string, unknown> {
  const presentation = normalizeLarkCardPresentation(input.presentation)
  const text = resultText(input.locale)
  const elements: Record<string, unknown>[] = []

  if (presentation.showQuote && input.quote?.trim()) {
    elements.push({
      tag: "markdown",
      element_id: "quote",
      content: `> ${text.quote}${sanitizeQuote(input.quote)}`,
    })
  }

  let rawAnswer = input.answer
  const lateMatch = LATE_DELIVERY_PREFIX_RE.exec(rawAnswer)
  if (lateMatch) {
    const isZhPrefix = Boolean(lateMatch[1])
    const slot = (lateMatch[1] ?? lateMatch[2] ?? "").trim()
    if (slot) {
      elements.push(
        larkCallout(
          isZhPrefix
            ? `**延迟补发（Catch-up）** · 原定执行窗口 ${escapeLarkCardText(slot)}`
            : `**Delayed delivery** · Originally scheduled for ${escapeLarkCardText(slot)}`,
          "warning",
          LARK_ICON.waiting
        )
      )
    }
    rawAnswer = rawAnswer.slice(lateMatch[0].length)
  }

  let mdCount = 0
  let imgCount = 0
  const answer = guardMarkdownTableLimit(
    replaceMermaidWithImages(neutralizeMentions(rawAnswer), input.mermaidImages)
  )
  for (const part of tokenizeAnswer(answer)) {
    if (part.kind === "img") {
      elements.push({
        tag: "img",
        element_id: `answer_img_${imgCount}`,
        // Placeholder: the URL/path rides here until the upload pre-pass
        // swaps in a real image_key (or degrades to a link / drops it).
        img_key: part.url,
        mode: "fit_horizontal",
        preview: true,
        corner_radius: "8px",
        alt: { tag: "plain_text", content: part.alt || "image" },
      })
      imgCount += 1
      continue
    }
    for (const chunk of splitMarkdownChunks(part.text)) {
      if (!chunk.trim()) continue
      elements.push({
        tag: "markdown",
        element_id: mdCount === 0 ? "answer" : `answer_${mdCount}`,
        content: chunk,
        ...larkCardMarkdownStyle(presentation),
      })
      mdCount += 1
    }
  }
  if (mdCount === 0 && imgCount === 0) {
    elements.push({ tag: "markdown", element_id: "answer", content: "—" })
  }

  if (input.status !== "done" && input.recovery) {
    elements.push(...recoveryElements(input.status, input.recovery, input.locale))
  }

  if (input.pagination && input.pagination.totalPages > 1) {
    elements.push(paginationElement(input.pagination, input.locale))
  }

  if (presentation.showFooter)
    elements.push(
      ...footerElements(
        { ...input, elapsedMs: presentation.showElapsed ? input.elapsedMs : undefined },
        text
      )
    )

  if (input.feedback?.token) {
    const zh = !input.locale || input.locale.toLowerCase().startsWith("zh")
    const upLabel =
      input.feedback.positiveCount && input.feedback.positiveCount > 0
        ? String(input.feedback.positiveCount)
        : ""
    const downLabel =
      input.feedback.negativeCount && input.feedback.negativeCount > 0
        ? String(input.feedback.negativeCount)
        : ""
    elements.push({
      tag: "column_set",
      element_id: "feedback_row",
      flex_mode: "none",
      horizontal_spacing: "6px",
      margin: "-2px 0 -4px 0",
      columns: [
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: [
            larkButton({
              text: upLabel || (zh ? "有帮助" : "Helpful"),
              type: "text",
              size: "small",
              icon: LARK_ICON.thumbsUp,
              hoverTips: zh ? "这条回答有帮助" : "Helpful answer",
              behaviors: [
                {
                  type: "callback",
                  value: {
                    actionId: `feedback:${input.feedback.token}:positive`,
                    action: "feedback",
                    token: input.feedback.token,
                    value: "positive",
                  },
                },
              ],
            }),
          ],
        },
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: [
            larkButton({
              text: downLabel || (zh ? "需改进" : "Needs work"),
              type: "text",
              size: "small",
              icon: LARK_ICON.thumbsDown,
              hoverTips: zh ? "这条回答需要改进" : "Needs improvement",
              behaviors: [
                {
                  type: "callback",
                  value: {
                    actionId: `feedback:${input.feedback.token}:negative`,
                    action: "feedback",
                    token: input.feedback.token,
                    value: "negative",
                  },
                },
              ],
            }),
          ],
        },
      ],
    })
  }

  const card: Record<string, unknown> = {
    schema: "2.0",
    config: {
      update_multi: true,
      enable_forward_interaction: true,
      ...larkCardConfigStyle(presentation),
      width_mode: presentation.width,
      summary: { content: summaryContent(input.answer, input.status, text) },
    },
    body: { ...larkCardBodyStyle(presentation), elements },
  }
  if (input.status !== "done") {
    const header = HEADER_BY_STATUS[input.status]
    const headerTag = input.recovery?.tag?.trim()
      ? [{ text: input.recovery.tag.trim(), tone: header.tone }]
      : presentation.showElapsed &&
          input.elapsedMs !== undefined &&
          Number.isFinite(input.elapsedMs)
        ? [{ text: `${(Math.max(0, input.elapsedMs) / 1000).toFixed(1)}s`, tone: header.tone }]
        : undefined
    card["header"] = {
      ...larkCardHeader({
        title: header.title(text),
        tone: header.tone,
        icon: header.icon,
        tags: presentation.headerTags ? undefined : headerTag,
      }),
      ...larkCardHeaderExtras(presentation),
      template: larkCardHeaderTheme(presentation, larkToneTemplate(header.tone)),
    }
  } else if (
    presentation.title ||
    presentation.subtitle ||
    presentation.headerIconKey ||
    presentation.headerTags
  ) {
    card.header = {
      ...larkCardHeader({ title: presentation.title || text.reply, tone: "success" }),
      ...larkCardHeaderExtras(presentation),
      template: larkCardHeaderTheme(presentation, "green"),
    }
  }
  return card
}

/** Wrap the payload as a standalone card segment (verbatim passthrough). */
export function buildLarkResultCardSegment(input: LarkResultCardInput): MessageSegment {
  const fallback = buildLarkResultCard(input)
  const presentation = normalizeLarkCardPresentation(input.presentation)
  if (input.status === "done" && presentation.resultTemplateEnabled) {
    const payload: LarkResultTemplatePayload = {
      type: "template",
      data: {
        template_id: presentation.resultTemplateId,
        template_version_name: presentation.resultTemplateVersion,
        template_variable: {
          answer: neutralizeMentions(input.answer),
          status: input.status,
          title: presentation.title || resultText(input.locale).reply,
          quote: presentation.showQuote ? sanitizeQuote(input.quote ?? "") : "",
          elapsed_ms:
            presentation.showElapsed && Number.isFinite(input.elapsedMs)
              ? Math.max(0, input.elapsedMs!)
              : 0,
          details_url:
            input.detailsUrl && WEB_URL_PATTERN.test(input.detailsUrl) ? input.detailsUrl : "",
        },
      },
      fallback,
    }
    return { type: "card", card: { kind: "lark", payload } }
  }
  return { type: "card", card: { kind: "lark", payload: fallback } }
}

/** Internal delivery envelope: the adapter consumes fallback before any network request. */
export interface LarkResultTemplatePayload {
  type: "template"
  data: {
    template_id: string
    template_version_name: string
    template_variable: Record<string, string | number>
  }
  fallback: Record<string, unknown>
}

export function isLarkResultTemplatePayload(value: unknown): value is LarkResultTemplatePayload {
  if (!value || typeof value !== "object") return false
  const candidate = value as Partial<LarkResultTemplatePayload>
  return (
    candidate.type === "template" &&
    typeof candidate.data?.template_id === "string" &&
    /^[A-Za-z0-9_.-]{1,100}$/.test(candidate.data.template_id) &&
    typeof candidate.data?.template_version_name === "string" &&
    /^[A-Za-z0-9_.-]{1,100}$/.test(candidate.data.template_version_name) &&
    Boolean(
      candidate.data.template_variable &&
      typeof candidate.data.template_variable === "object" &&
      !Array.isArray(candidate.data.template_variable)
    ) &&
    Object.values(candidate.data.template_variable).every(
      (item) => typeof item === "string" || (typeof item === "number" && Number.isFinite(item))
    ) &&
    candidate.fallback?.schema === "2.0"
  )
}

export interface WithLarkResultCardInput extends Omit<LarkResultCardInput, "answer"> {
  /**
   * Answer used when the segment list carries no markdown/text to wrap —
   * e.g. an empty `outboundSegments` whose whole reply is the card.
   */
  fallbackAnswer?: string
  mermaidImages?: Record<number, string>
  scheduledTaskSource?: { label: string; url?: string }
  pagination?: LarkResultCardInput["pagination"]
  feedback?: LarkResultCardInput["feedback"]
  recovery?: LarkResultCardInput["recovery"]
}

/**
 * Project the final answer into a result-card segment inside a projected
 * outbound segment list: the LAST markdown/text segment's content becomes
 * the card's answer and is replaced in place; leading a2ui / media
 * segments pass through untouched. When no markdown/text segment exists
 * the card is appended — but only when `fallbackAnswer` is non-empty.
 *
 * The returned list may mix the card with other segments; the caller is
 * responsible for shipping the card as its own outbound request (the
 * Lark multi-segment combiner would otherwise degrade it to "[card]").
 */
export function withLarkResultCard(
  segments: MessageSegment[],
  input: WithLarkResultCardInput
): MessageSegment[] {
  let answerIndex = -1
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i].type === "markdown" || segments[i].type === "text") {
      answerIndex = i
      break
    }
  }
  if (answerIndex >= 0) {
    const seg = segments[answerIndex]
    // The scan above only stops on markdown | text, so the second branch
    // is always a text segment — the `""` fallback is unreachable.
    const answer = seg.type === "markdown" ? seg.md : seg.type === "text" ? seg.text : ""
    const card = buildLarkResultCardSegment({ ...input, answer })
    return [...segments.slice(0, answerIndex), card, ...segments.slice(answerIndex + 1)]
  }
  const fallback = input.fallbackAnswer?.trim()
  if (fallback) {
    return [...segments, buildLarkResultCardSegment({ ...input, answer: input.fallbackAnswer! })]
  }
  return segments
}

/**
 * Group a segment list into per-request units for `enqueueOutbound`.
 * A `card` segment only survives Lark serialization verbatim as its
 * request's SOLE segment — the multi-segment combiner degrades a mixed-in
 * card to a "[card]" label — so each card becomes its own group while
 * contiguous non-card runs keep today's combined body. Order is
 * preserved; `[a2ui, card]` enqueues the surface message first, then the
 * result card.
 */
export function splitLarkCardSegments(segments: MessageSegment[]): MessageSegment[][] {
  const groups: MessageSegment[][] = []
  let run: MessageSegment[] = []
  for (const seg of segments) {
    if (seg.type === "card") {
      if (run.length > 0) {
        groups.push(run)
        run = []
      }
      groups.push([seg])
      continue
    }
    run.push(seg)
  }
  if (run.length > 0) groups.push(run)
  return groups
}
