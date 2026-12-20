/**
 * Lark card serialiser — Task 82.
 *
 * Converts MessageSegments to Lark API request body shapes
 * (im_v1 cards 2.0 / text / post / image).
 *
 * Lark markdown special chars that need escaping:
 *   \  →  \\
 *   @  →  \@  (would otherwise trigger a mention)
 *
 * Lark supports: **bold**, *italic*, [link](url), line breaks (\n).
 */

import type {
  A2UISegmentContent,
  MessageSegment,
} from "@cognia/plugin-contract/types/connectors/segment"
import {
  resolveButtonWireAction,
  recordCallbackBinding,
  walkA2UISurface,
  type A2UIWalkNode,
  bindingHintFields,
} from "@/lib/connectors/adapters/_shared/a2ui-mapper"
import { buildLarkCommandFrame, buildLarkCommandReply, chineseHalf } from "./command-cards"
import { renderStructuredLarkA2UICard } from "./structured-cards"
import {
  LARK_ICON,
  disarmLarkCardTags,
  escapeLarkCardText,
  larkButtonRow,
  larkCallout,
  larkCard,
  larkCollapsiblePanel,
  larkInlineCode,
  larkInteractiveContainer,
  larkNote,
  larkSidebarUrl,
  type LarkCardTone,
  type LarkIcon,
} from "./card-kit"

// ---------------------------------------------------------------------------
// Lark message body shape (im/v1/messages)
// ---------------------------------------------------------------------------

export type LarkMsgType = "text" | "interactive" | "image" | "post" | "audio" | "media" | "file"

export interface LarkMessageBody {
  msg_type: LarkMsgType
  /** JSON-stringified content per msg_type. */
  content: string
}

// ---------------------------------------------------------------------------
// Markdown escape
// ---------------------------------------------------------------------------

/**
 * Text shown verbatim inside a card `markdown` element. Card markdown escapes
 * with HTML entities, not backslashes (a backslash renders as itself, which
 * is how "\\@机器人" reached the chat); see `escapeLarkCardText`.
 */
export function escapeLarkMarkdown(text: string): string {
  return escapeLarkCardText(text)
}

/**
 * Markdown meant to render as markdown, with every `<at` opener broken by a
 * zero-width space so authored text can never mention anyone.
 */
function disarmLarkMentions(markdown: string): string {
  return markdown.replace(/<at\b/gi, "<\u200Bat")
}

function usesCommandFrame(surfaceId: string): boolean {
  return /^(help:|welcome:|schedule-list-)/.test(surfaceId)
}

/**
 * How a projected surface's header reads, from what its id says it is: an
 * approval asks for a decision (orange), a question asks for an answer, help
 * and the schedule list inform.
 */
function surfaceHeaderStyle(surfaceId: string): {
  tone: LarkCardTone
  icon?: LarkIcon
  tags?: Array<{ text: string; tone?: LarkCardTone }>
} {
  if (surfaceId.startsWith("tool_approve:"))
    return {
      tone: "warning",
      icon: LARK_ICON.approval,
      tags: [{ text: "需授权", tone: "warning" }],
    }
  if (surfaceId.startsWith("plan_approve:"))
    return {
      tone: "warning",
      icon: LARK_ICON.approval,
      tags: [{ text: "待批准", tone: "warning" }],
    }
  if (surfaceId.startsWith("media_grant:"))
    return { tone: "warning", icon: LARK_ICON.safe, tags: [{ text: "附件授权", tone: "warning" }] }
  if (/^(wfsurf:|wffanout:)/.test(surfaceId))
    return {
      tone: "warning",
      icon: LARK_ICON.approval,
      tags: [{ text: "工作流审批", tone: "warning" }],
    }
  if (surfaceId.startsWith("au_"))
    return { tone: "info", icon: LARK_ICON.help, tags: [{ text: "需要回答", tone: "info" }] }
  if (/^(help:|welcome:)/.test(surfaceId)) return { tone: "info", icon: LARK_ICON.bot }
  if (surfaceId.startsWith("schedule-list-")) return { tone: "info", icon: LARK_ICON.calendar }
  if (/^(issue:|issue-)/.test(surfaceId))
    return { tone: "info", icon: LARK_ICON.todo, tags: [{ text: "Issue", tone: "info" }] }
  if (surfaceId.startsWith("room_handoff:"))
    return { tone: "info", icon: LARK_ICON.member, tags: [{ text: "小队转交", tone: "info" }] }
  return { tone: "info" }
}

const APPROVAL_SURFACE_PATTERN =
  /^(tool_approve:|plan_approve:|media_grant:|wfsurf:|wffanout:|room_handoff:|personal_disclosure:)/

export { buildLarkCommandFrame, buildLarkCommandReply }

// ---------------------------------------------------------------------------
// Segment → Lark body
// ---------------------------------------------------------------------------

/**
 * Render a single MessageSegment as a LarkMessageBody.
 *
 * Voice/video/file/image segments must already carry a Lark-resolved key
 * (no `://` in the URL) — `resolveLarkMediaKeys` in `upload.ts` performs
 * the upload pre-pass. Segments whose URL is still a remote URL fall back
 * to a text-link rendering so the message is never silently dropped.
 *
 * `reply`, `emoji`, `location`, `poll` have no native Lark representation
 * and return null (the multi-segment combiner emits a `[type]` placeholder).
 */
export function segmentToLarkBody(seg: MessageSegment): LarkMessageBody | null {
  switch (seg.type) {
    case "text":
      return {
        msg_type: "text",
        content: JSON.stringify({ text: seg.text }),
      }

    case "markdown": {
      const escaped = disarmLarkMentions(seg.md)
      return {
        msg_type: "interactive",
        content: JSON.stringify({
          schema: "2.0",
          body: { elements: [{ tag: "markdown", content: escaped }] },
        }),
      }
    }

    case "image":
      // image_key body when the upload pre-pass has resolved the key;
      // otherwise fall back to a text-link rendering.
      if (!seg.url.includes("://")) {
        return {
          msg_type: "image",
          content: JSON.stringify({ image_key: seg.url }),
        }
      }
      return {
        msg_type: "text",
        content: JSON.stringify({ text: `[image](${seg.url})` }),
      }

    case "voice":
      // Lark requires opus voice via msg_type=audio + file_key. The upload
      // pre-pass resolves the key; bare URLs degrade to a text-link.
      if (!seg.url.includes("://")) {
        return {
          msg_type: "audio",
          content: JSON.stringify({ file_key: seg.url }),
        }
      }
      return {
        msg_type: "text",
        content: JSON.stringify({ text: `[voice](${seg.url})` }),
      }

    case "video":
      // msg_type=media for short-video file_keys. Bare URLs degrade to text.
      if (!seg.url.includes("://")) {
        return {
          msg_type: "media",
          content: JSON.stringify({ file_key: seg.url }),
        }
      }
      return {
        msg_type: "text",
        content: JSON.stringify({ text: `[video](${seg.url})` }),
      }

    case "file":
      // msg_type=file requires the uploaded file_key + file_name; URLs
      // degrade to a markdown-style link in text.
      if (!seg.url.includes("://")) {
        return {
          msg_type: "file",
          content: JSON.stringify({ file_key: seg.url, file_name: seg.name }),
        }
      }
      return {
        msg_type: "text",
        content: JSON.stringify({ text: `[${seg.name}](${seg.url})` }),
      }

    case "code": {
      const lang = seg.language ?? ""
      const block = lang ? `\`\`\`${lang}\n${seg.code}\n\`\`\`` : `\`\`\`\n${seg.code}\n\`\`\``
      return {
        msg_type: "text",
        content: JSON.stringify({ text: block }),
      }
    }

    case "mention":
      // Documented text-message mention syntax: the ATTRIBUTE is `user_id`
      // (its value may be an open_id / user_id, or "all"); the inner text is
      // the fallback display name. `<at open_id="…">` is not documented and
      // renders as literal text.
      return {
        msg_type: "text",
        content: JSON.stringify({
          text: `<at user_id="${seg.userId}">${seg.displayName ?? ""}</at>`,
        }),
      }

    case "card": {
      // Platform-native card passthrough: when the opaque payload already
      // looks like Lark interactive-card JSON, ship it verbatim as
      // msg_type=interactive (this is what `send.card` + `rich-card.lark`
      // declare). Foreign card dialects (Slack Block Kit, …) keep the
      // plain-text placeholder.
      if (isLarkCardPayload(seg.card?.payload)) {
        return {
          msg_type: "interactive",
          content: JSON.stringify(seg.card.payload),
        }
      }
      return {
        msg_type: "text",
        content: JSON.stringify({ text: "[card]" }),
      }
    }

    case "a2ui":
      // Sync fallback: plain text mirror. `serializeOutboundAsync`
      // routes a2ui segments through `buildLarkA2UICard` for the full
      // Lark Interactive Card projection.
      return {
        msg_type: "text",
        content: JSON.stringify({ text: seg.plainTextMirror }),
      }

    case "reply":
    case "emoji":
    case "location":
    case "poll":
      return null

    default:
      return null
  }
}

/**
 * Duck-type check for Lark interactive-card JSON: a card body has an
 * `elements` array (v1), locale-keyed `i18n_elements`, a `header` object,
 * or a Card 2.0 `schema` marker. Exported so the upload pre-pass
 * (`resolveLarkMediaKeys`) can find `img` elements inside card payloads
 * without re-implementing the detection.
 */
export function isLarkCardPayload(payload: unknown): payload is Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
  const p = payload as Record<string, unknown>
  return (
    Array.isArray(p["elements"]) ||
    (typeof p["i18n_elements"] === "object" && p["i18n_elements"] !== null) ||
    (typeof p["header"] === "object" && p["header"] !== null) ||
    typeof p["schema"] === "string" ||
    (p.type === "template" && isRecord(p.data) && typeof p.data.template_id === "string")
  )
}

// ---------------------------------------------------------------------------
// Lark A2UI mapper — Interactive Card projection (G3.4)
// ---------------------------------------------------------------------------

export interface LarkA2UIMapperInput {
  adapterId: string
  surfaceId: string
  surface: A2UISegmentContent
  conversationKey?: string
}

interface LarkCardElement {
  tag: string
  [k: string]: unknown
}

const RECIPIENT_PREFIX_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/^邮箱\s*\/\s*Email\s+/i, "邮箱"],
  [/^会话\s*\/\s*Chat\s+/i, "群聊"],
  [/^成员\s*\/\s*Person\s+/i, "成员"],
  [/^仓库\s*\/\s*Repository\s+/i, "仓库"],
  [/^网站\s*\/\s*Site\s+/i, "网站"],
  [/^团队工作区\s*\/\s*Team workspace\s+/i, "工作区"],
  [/^公开链接\s*\/\s*Public link\s*/i, "公开链接"],
  [/^无法识别的收件人\s*\/\s*.*$/i, "未知目标"],
]

/**
 * Format bilingual outbound-recipient copy from `buildToolApprovalSurface` into
 * clean single-language Card 2.0 target rows + a quiet fence explanation note.
 */
function formatToolRecipientsElements(rawText: string): LarkCardElement[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const targetLines: string[] = []
  const noteLines: string[] = []
  for (const line of lines) {
    if (/^发送给\s*\/\s*Sends to[:：]?$/i.test(line)) continue
    if (line.startsWith("- ")) {
      const body = line.slice(2).trim()
      let matched = false
      for (const [pattern, badge] of RECIPIENT_PREFIX_MAP) {
        if (pattern.test(body)) {
          const rest = disarmLarkCardTags(
            body
              .replace(pattern, "")
              .replace(/（lark）/i, "")
              .replace(/\(lark\)/i, "")
              .trim()
          )
          const tag = badge === "群聊" && /（lark）|\(lark\)/i.test(body) ? "飞书群" : badge
          targetLines.push(
            rest
              ? `<text_tag color='neutral'>${escapeLarkMarkdown(tag)}</text_tag> ${larkInlineCode(rest)}`
              : `<text_tag color='neutral'>${escapeLarkMarkdown(tag)}</text_tag>`
          )
          matched = true
          break
        }
      }
      if (!matched) targetLines.push(`• ${escapeLarkMarkdown(disarmLarkMentions(body))}`)
      continue
    }
    noteLines.push(chineseHalf(line))
  }
  const elements: LarkCardElement[] = [
    {
      tag: "column_set",
      background_style: "orange-50",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          padding: "10px 12px 10px 12px",
          vertical_spacing: "4px",
          elements: [
            {
              tag: "markdown",
              content:
                targetLines.length > 0
                  ? `**发送目标（${targetLines.length} 项）**`
                  : "**发送目标**",
              text_size: "notation",
              icon: { tag: "standard_icon", token: LARK_ICON.warning, color: "orange" },
            },
            ...(targetLines.length > 0
              ? [
                  {
                    tag: "markdown",
                    content: targetLines.join("\n"),
                    text_size: "notation",
                  },
                ]
              : []),
          ],
        },
      ],
    },
  ]
  if (noteLines.length > 0) {
    elements.push(larkNote(escapeLarkMarkdown(noteLines.join(" "))) as LarkCardElement)
  }
  return elements
}

/** Extract the tool identifier from `工具授权 / Tool approval: <name>` or `工具授权：<name>` titles. */
function extractToolApprovalName(rawTitle: string): string | undefined {
  const trimmed = rawTitle.trim()
  const enMatch = /Tool approval:\s*(.+)$/i.exec(trimmed)
  if (enMatch?.[1]?.trim()) return enMatch[1].trim()
  const zhMatch = /^工具授权\s*[:：]\s*(.+)$/.exec(trimmed)
  return zhMatch?.[1]?.trim() || undefined
}

/** Project the resolved A2UI tree to Card 2.0 while preserving callback bindings. */
export async function buildLarkA2UICard(input: LarkA2UIMapperInput): Promise<LarkMessageBody> {
  const nodes = new Map<string, A2UIWalkNode>()
  walkA2UISurface(input.surface, (node) => nodes.set(node.id, node))
  const denyNode = nodes.get("deny")
  const isToolApprovalCard =
    input.surfaceId.startsWith("tool_approve:") ||
    (denyNode?.component === "Button" &&
      typeof denyNode.raw.value === "string" &&
      denyNode.raw.value.startsWith("tool_deny:"))
  const hasToolRecipients = isToolApprovalCard && nodes.has("recipients")
  const isAskUserCard = input.surfaceId.startsWith("au_")
  const isApprovalCard = APPROVAL_SURFACE_PATTERN.test(input.surfaceId) || isToolApprovalCard
  const cleanApprovalCopy = (text: string) =>
    isApprovalCard || isAskUserCard ? chineseHalf(text) : text
  const rootRaw = nodes.get(input.surface.rootId)?.raw ?? {}
  const auqTags: Array<{ text: string; tone?: LarkCardTone }> = []
  if (isAskUserCard) {
    const auqHeader = typeof rootRaw.auqHeader === "string" ? rootRaw.auqHeader.trim() : ""
    const auqStep = rootRaw.auqStep as { current?: number; total?: number } | undefined
    if (auqHeader) auqTags.push({ text: auqHeader.slice(0, 18), tone: "info" })
    if (auqStep && typeof auqStep.current === "number" && typeof auqStep.total === "number") {
      auqTags.push({ text: `问题 ${auqStep.current}/${auqStep.total}`, tone: "neutral" })
    }
    if (rootRaw.auqMultiSelect === true) {
      auqTags.push({ text: "多选", tone: "info" })
    } else if (auqTags.length === 0) {
      auqTags.push({ text: "需要回答", tone: "info" })
    }
  }
  const visited = new Set<string>()
  let header: { title: { content: string; tag: string } } | undefined
  let tableCount = 0
  const plain = (content: string) => ({ tag: "plain_text", content })
  const markdown = (content: string): LarkCardElement => ({ tag: "markdown", content })
  const formName = (id: string) => JSON.stringify([input.surfaceId, id])
  const callback = async (node: A2UIWalkNode, extra: Record<string, unknown> = {}) => {
    const action = stringValue(node.raw.action) || node.id
    const { actionId, recordBinding } = resolveButtonWireAction(input.surfaceId, node)
    if (recordBinding)
      await recordCallbackBinding({
        adapterId: input.adapterId,
        actionId,
        surfaceId: input.surfaceId,
        componentId: node.id,
        conversationKey: input.conversationKey,
        ...bindingHintFields(node.raw),
      })
    return [
      {
        type: "callback",
        value: {
          actionId,
          surfaceId: input.surfaceId,
          componentId: node.id,
          ...(node.component === "Button" ? { action } : {}),
          ...extra,
        },
      },
    ]
  }
  const structuredCard = await renderStructuredLarkA2UICard({
    surfaceId: input.surfaceId,
    surface: input.surface,
    nodes,
    callback,
  })
  if (structuredCard) {
    return {
      msg_type: "interactive",
      content: JSON.stringify(boundGeneratedCard(structuredCard)),
    }
  }
  const render = async (id: string, inForm = false, depth = 0): Promise<LarkCardElement[]> => {
    if (visited.has(id)) return []
    visited.add(id)
    const node = nodes.get(id)
    if (!node) return []
    const raw = node.raw
    const children = async (form = inForm, level = depth) => {
      const result: LarkCardElement[] = []
      for (const child of node.childIds) result.push(...(await render(child, form, level)))
      return result
    }
    const label = stringValue(raw.label) || stringValue(raw.placeholder)
    const common = {
      ...(raw.disabled === true ? { disabled: true } : {}),
      ...(inForm
        ? { name: formName(id), ...(raw.required === true ? { required: true } : {}) }
        : {}),
    }
    switch (node.component) {
      case "Card": {
        const title = stringValue(raw.title)
        const result: LarkCardElement[] = []
        if (title && !header) {
          const toolName = isToolApprovalCard ? extractToolApprovalName(title) : undefined
          const headerTitle = toolName
            ? `${hasToolRecipients ? "外发授权" : "工具授权"} · ${toolName}`
            : cleanApprovalCopy(title)
          header = { title: plain(headerTitle) }
        } else if (title) result.push(markdown(`**${escapeLarkMarkdown(title)}**`))
        if (raw.description) result.push(markdown(escapeLarkMarkdown(stringValue(raw.description))))
        return [...result, ...groupButtons(await children())]
      }
      case "Text": {
        const rawText = stringValue(raw.text)
        if (!rawText) return []
        if (isApprovalCard && node.id === "recipients") {
          return formatToolRecipientsElements(rawText)
        }
        // When an outbound tool approval already names the tool in the header
        // and lists targets in the structured recipient box, drop the redundant
        // generic "助手想运行工具 X。是否允许？" sentence to keep the card crisp.
        if (
          hasToolRecipients &&
          node.id === "prompt" &&
          /^助手想运行工具\s*[“"]/.test(rawText.trim())
        ) {
          return []
        }
        const cleaned = node.id === "prompt" ? cleanApprovalCopy(rawText) : rawText
        const text = escapeLarkMarkdown(cleaned)
        return [markdown(/^heading[123]$/.test(stringValue(raw.variant)) ? `**${text}**` : text)]
      }
      case "Link": {
        const href = stringValue(raw.href).trim()
        if (!href) return []
        const linkLabel = escapeLarkMarkdown(stringValue(raw.text) || href)
        if (/^https?:\/\//i.test(href)) {
          return [markdown(`[${linkLabel}](${larkSidebarUrl(href)})`)]
        }
        // Feishu Card 2.0 markdown only permits http(s) hyperlinks; keep
        // internal/app deep-links readable as quiet notation instead of dead links.
        return [
          larkNote(
            linkLabel === escapeLarkMarkdown(href)
              ? linkLabel
              : `${linkLabel} · ${escapeLarkMarkdown(href)}`
          ),
        ]
      }
      case "Alert": {
        const alertVariant = stringValue(raw.variant)
        const alertTone: LarkCardTone =
          alertVariant === "destructive" || alertVariant === "error"
            ? "danger"
            : alertVariant === "success"
              ? "success"
              : alertVariant === "info"
                ? "info"
                : "warning"
        const alertIcon =
          alertTone === "danger"
            ? LARK_ICON.error
            : alertTone === "success"
              ? LARK_ICON.success
              : alertTone === "info"
                ? LARK_ICON.info
                : LARK_ICON.warning
        const alertTitle = escapeLarkMarkdown(stringValue(raw.title) || "Alert")
        const alertBody = escapeLarkMarkdown(stringValue(raw.message) || stringValue(raw.text))
        return [
          larkCallout(
            alertBody ? `**${alertTitle}** ${alertBody}` : `**${alertTitle}**`,
            alertTone,
            alertIcon
          ) as LarkCardElement,
        ]
      }
      case "Divider":
        return [{ tag: "hr" }]
      case "Image": {
        const imgSrc = stringValue(raw.src) || stringValue(raw.url)
        if (!imgSrc) return []
        const alt = stringValue(raw.alt) || "image"
        const imgTitle = stringValue(raw.title)
        const isDirectKey = /^img_[A-Za-z0-9_-]+$/.test(imgSrc) || /^data:image\//i.test(imgSrc)
        const imgEl: LarkCardElement =
          !isDirectKey && imgSrc.includes("://")
            ? markdown(`[${escapeLarkMarkdown(alt)}](${imgSrc})`)
            : {
                tag: "img",
                img_key: imgSrc,
                mode: "fit_horizontal",
                preview: true,
                corner_radius: "8px",
                alt: plain(alt),
              }
        return [
          ...(imgTitle ? [larkNote(escapeLarkMarkdown(imgTitle)) as LarkCardElement] : []),
          imgEl,
        ]
      }
      case "Mermaid": {
        const mmSrc = stringValue(raw.src)
        const mmTitle = stringValue(raw.title)
        const mmCode = stringValue(raw.code)
        const isImg = /^img_[A-Za-z0-9_-]+$/.test(mmSrc) || /^data:image\//i.test(mmSrc)
        return [
          ...(mmTitle ? [larkNote(escapeLarkMarkdown(mmTitle)) as LarkCardElement] : []),
          isImg
            ? ({
                tag: "img",
                img_key: mmSrc,
                mode: "fit_horizontal",
                preview: true,
                corner_radius: "8px",
                alt: plain(mmTitle || "流程图预览"),
              } as LarkCardElement)
            : markdown(`\`\`\`mermaid\n${mmCode}\n\`\`\``),
        ]
      }
      case "Button": {
        const href = stringValue(raw.href) || stringValue(raw.url)
        const action = stringValue(raw.action)
        const buttonText = stringValue(raw.text) || action || "Button"
        const formAction = inForm
          ? raw.formAction === "reset" || action === "reset"
            ? "reset"
            : raw.formAction === "submit" || action === "submit" || action === "formSubmit"
              ? "submit"
              : undefined
          : undefined

        // AskUser option choices render as rich bordered selectable
        // `interactive_container` cards with description, recommended badge,
        // numbered index pill, and optional visual/markdown preview.
        if (isAskUserCard && node.id.startsWith("opt_") && !inForm && !href) {
          const picked = raw.variant === "primary" || buttonText.startsWith("✓ ")
          const cleanLabel = buttonText.replace(/^✓\s+/, "")
          const optIdx =
            typeof raw.optionIndex === "number" && Number.isInteger(raw.optionIndex)
              ? raw.optionIndex
              : Number(node.id.slice(4)) + 1
          const optDesc = stringValue(raw.description)
          const optPreview = stringValue(raw.preview)
          const optFormat = stringValue(raw.previewFormat)
          const isRecommended = raw.recommended === true
          const isImgPreview =
            Boolean(optPreview) &&
            (optFormat === "image" ||
              /^img_[A-Za-z0-9_-]+$/.test(optPreview) ||
              /^data:image\//i.test(optPreview))
          const titleBits = [
            `**${escapeLarkMarkdown(cleanLabel)}**`,
            isRecommended ? "<text_tag color='green'>推荐</text_tag>" : undefined,
          ]
            .filter(Boolean)
            .join(" ")
          const leftBody = optDesc
            ? `${titleBits}\n<font color='grey'>${escapeLarkMarkdown(optDesc)}</font>`
            : titleBits
          const rightBadge = picked
            ? "<text_tag color='blue'>✓ 已选</text_tag>"
            : Number.isFinite(optIdx)
              ? `\`${optIdx}\``
              : ""
          const cardInner: Record<string, unknown>[] = []
          if (isImgPreview) {
            cardInner.push({
              tag: "img",
              img_key: optPreview,
              mode: "fit_horizontal",
              preview: true,
              corner_radius: "6px",
              alt: plain(cleanLabel),
            })
          }
          cardInner.push({
            tag: "column_set",
            flex_mode: "none",
            horizontal_spacing: "8px",
            columns: [
              {
                tag: "column",
                width: "weighted",
                weight: 1,
                vertical_align: "center",
                elements: [markdown(leftBody)],
              },
              ...(rightBadge
                ? [
                    {
                      tag: "column",
                      width: "auto",
                      horizontal_align: "right",
                      vertical_align: "center",
                      elements: [markdown(rightBadge)],
                    },
                  ]
                : []),
            ],
          })
          const inlineShortPreview =
            Boolean(optPreview) && !isImgPreview && optPreview.length <= 240
          if (inlineShortPreview) {
            cardInner.push({
              tag: "markdown",
              content: optPreview.replace(/<at\b/gi, "<\u200Bat"),
              text_size: "notation",
            })
          }
          const optionCard = larkInteractiveContainer({
            hasBorder: true,
            borderColor: picked ? "blue" : "grey",
            backgroundStyle: picked ? "blue-50" : "default",
            cornerRadius: "8px",
            padding: "8px 12px 8px 12px",
            verticalSpacing: "6px",
            behaviors: await callback(node),
            elements: cardInner,
          }) as LarkCardElement
          if (isImgPreview) {
            optionCard._auqVisualCard = true
          }
          if (optPreview && !isImgPreview && !inlineShortPreview) {
            return [
              optionCard,
              larkCollapsiblePanel({
                title: `展开「${cleanLabel.slice(0, 24)}」方案预览`,
                borderless: true,
                backgroundColor: "grey-50",
                expanded: false,
                elements: [
                  {
                    tag: "markdown",
                    content: optPreview.slice(0, 1200).replace(/<at\b/gi, "<\u200Bat"),
                    text_size: "notation",
                  },
                ],
              }) as LarkCardElement,
            ]
          }
          return [optionCard]
        }

        const isApprovalSurface = isApprovalCard || node.id === "btn_confirm"
        const displayButtonText =
          isApprovalSurface || isAskUserCard ? cleanApprovalCopy(buttonText) : buttonText
        const approvalIcon =
          isApprovalSurface &&
          (node.id === "allow" || node.id === "approve" || node.id === "btn_confirm")
            ? { tag: "standard_icon", token: LARK_ICON.done }
            : isApprovalSurface && (node.id === "deny" || node.id === "reject")
              ? { tag: "standard_icon", token: LARK_ICON.close }
              : undefined
        const resolvedType =
          raw.variant === "primary"
            ? "primary_filled"
            : raw.variant === "destructive"
              ? "danger"
              : input.surfaceId.startsWith("au_") && node.id === "skip"
                ? "default"
                : isApprovalSurface &&
                    (node.id === "allow" ||
                      node.id === "approve" ||
                      node.id === "btn_confirm" ||
                      node.id === "session")
                  ? "primary_filled"
                  : isApprovalSurface && (node.id === "deny" || node.id === "reject")
                    ? "danger"
                    : "default"

        const confirmDialog =
          input.surfaceId.startsWith("personal_disclosure:") && node.id === "share"
            ? {
                title: plain("确认分享到群聊？"),
                text: plain("确认后该回复将公开发送到当前群聊，群内所有成员可见。"),
              }
            : undefined

        return [
          {
            tag: "button",
            ...common,
            text: plain(displayButtonText),
            ...(approvalIcon ? { icon: approvalIcon } : {}),
            // The one action a card asks for is filled; the rest stay quiet.
            type: resolvedType,
            size: "medium",
            ...(confirmDialog ? { confirm: confirmDialog } : {}),
            ...(formAction ? { form_action_type: formAction } : {}),
            ...(formAction === "reset"
              ? {}
              : {
                  behaviors:
                    href && /^https?:\/\//i.test(href)
                      ? [{ type: "open_url", default_url: larkSidebarUrl(href) }]
                      : await callback(node, inForm ? { formNames: true } : {}),
                }),
          },
        ]
      }
      case "Checkbox":
        return [
          {
            tag: "checker",
            ...common,
            checked:
              raw.checked === true ||
              (raw.checked === undefined && (raw.value === true || raw.value === "true")),
            text: plain(label || stringValue(raw.text) || "Checkbox"),
            behaviors: await callback(node),
          },
        ]
      case "TextField":
      case "TextArea": {
        if (isAskUserCard && node.id === "answer_text" && !inForm) {
          const hasOptions = nodes.has("opts")
          const submitBehaviors = await callback(node, { action: "submit_text" })
          return [
            {
              tag: "form",
              name: "auq_custom_form",
              direction: "horizontal",
              horizontal_spacing: "8px",
              elements: [
                {
                  tag: "column_set",
                  flex_mode: "none",
                  horizontal_spacing: "8px",
                  columns: [
                    {
                      tag: "column",
                      width: "weighted",
                      weight: 1,
                      vertical_align: "center",
                      elements: [
                        {
                          tag: "input",
                          name: "customAnswer",
                          width: "fill",
                          placeholder: plain(
                            hasOptions ? "其他想法？直接输入自定义回答…" : "输入你的回答…"
                          ),
                        },
                      ],
                    },
                    {
                      tag: "column",
                      width: "auto",
                      vertical_align: "center",
                      elements: [
                        {
                          tag: "button",
                          name: "auq_custom_submit",
                          text: plain("发送回答"),
                          type: hasOptions ? "default" : "primary_filled",
                          size: "medium",
                          form_action_type: "submit",
                          behaviors: submitBehaviors,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ]
        }
        return [
          {
            tag: "input",
            ...common,
            placeholder: plain(cleanApprovalCopy(label || "Input")),
            ...(raw.label ? { label: plain(cleanApprovalCopy(stringValue(raw.label))) } : {}),
            default_value: stringValue(raw.value),
            input_type:
              node.component === "TextArea"
                ? "multiline_text"
                : raw.type === "password"
                  ? "password"
                  : "text",
            ...(node.component === "TextArea"
              ? { rows: Math.max(1, Math.min(20, Math.floor(Number(raw.rows) || 5))) }
              : {}),
            ...(typeof raw.maxLength === "number"
              ? { max_length: Math.max(1, Math.min(1000, Math.floor(raw.maxLength))) }
              : {}),
            behaviors: await callback(node),
          },
        ]
      }
      case "Select":
      case "RadioGroup": {
        const options = Array.isArray(raw.options)
          ? raw.options
              .filter(isRecord)
              .filter((o) => typeof o.value === "string" || typeof o.value === "number")
              .map((o) => ({
                text: plain(stringValue(o.label) || stringValue(o.value)),
                value: String(o.value),
              }))
          : []
        if (!options.length) return [markdown(label || "Select")]
        const multiple = raw.multiple === true
        const selected = (Array.isArray(raw.value) ? raw.value : [raw.value])
          .map(stringValue)
          .filter((v) => options.some((o) => o.value === v))
        const control: LarkCardElement = {
          tag: multiple ? "multi_select_static" : "select_static",
          ...common,
          placeholder: plain(label || "Select"),
          options,
          ...(multiple
            ? { name: formName(id), selected_values: selected, required: raw.required === true }
            : {
                ...(selected[0] ? { initial_option: selected[0] } : {}),
                behaviors: await callback(node),
              }),
        }
        if (multiple && !inForm) {
          // Multi-select is legal only inside a form. A one-field form keeps
          // the canonical Select callback when the user submits the choices.
          return [
            {
              tag: "form",
              name: formName(`${id}:form`),
              elements: [
                control,
                {
                  tag: "button",
                  name: formName(`${id}:submit`),
                  text: plain("Submit"),
                  form_action_type: "submit",
                  behaviors: await callback(node, { selectField: formName(id) }),
                },
              ],
            },
          ]
        }
        return [control]
      }
      case "DatePicker":
      case "TimePicker":
      case "DateTimePicker": {
        const kind =
          node.component === "DatePicker"
            ? "date"
            : node.component === "TimePicker"
              ? "time"
              : "datetime"
        const initial = stringValue(raw.value)
        // Card initial values are wall-clock strings, not ISO timestamps.
        // Omit zone-bearing datetimes rather than silently changing their zone.
        const valid =
          kind === "date"
            ? /^\d{4}-\d{2}-\d{2}$/.test(initial)
            : kind === "time"
              ? /^\d{2}:\d{2}$/.test(initial)
              : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/.test(initial)
        return [
          {
            tag: kind === "date" ? "date_picker" : `picker_${kind}`,
            ...common,
            placeholder: plain(label || "Select"),
            ...(valid ? { [`initial_${kind}`]: initial.replace("T", " ") } : {}),
            behaviors: await callback(node),
          },
        ]
      }
      case "FormGroup": {
        const contents = await children(true, depth + 1)
        const prefix = [raw.legend, raw.description]
          .filter(Boolean)
          .map((v) => markdown(escapeLarkMarkdown(stringValue(v))))
        if (inForm) return [...prefix, ...contents]
        const hasSubmit = (items: LarkCardElement[]): boolean =>
          items.some(
            (e) =>
              e.form_action_type === "submit" ||
              (Array.isArray(e.elements) && hasSubmit(e.elements)) ||
              (Array.isArray(e.columns) && hasSubmit(e.columns))
          )
        if (!hasSubmit(contents))
          contents.push({
            tag: "button",
            name: formName(`${id}:submit`),
            text: plain("Submit"),
            form_action_type: "submit",
            behaviors: await callback(node, { formNames: true }),
          })
        return [...prefix, { tag: "form", name: formName(id), elements: contents }]
      }
      case "Row": {
        const columns: LarkCardElement[][] = []
        for (const child of node.childIds) columns.push(await render(child, inForm, depth + 2))
        const rendered = columns.flat()
        // Tables and forms must remain at their legal root placement. Deep
        // layouts flatten before exceeding Feishu's five-container limit.
        if (depth >= 3 || containsTag(rendered, ["table", "form"])) return rendered
        // Tool-approval actions use a symmetric 2-column Allow/Deny primary bar
        // (`flex_mode: "none"` keeps both buttons side-by-side even on 375px
        // mobile) plus full-width secondary scope buttons underneath, eliminating
        // awkward 2+1 wrapping. When a wired `deny` binding is present at root
        // level, wrap the optional reason input + single Allow/Deny bar inside
        // ONE legal root-level Card 2.0 `form` (forms may never nest inside
        // `collapsible_panel` or other containers).
        if (
          isToolApprovalCard &&
          node.id === "actions" &&
          rendered.length >= 2 &&
          rendered.every((element) => element.tag === "button")
        ) {
          const allowIdx = node.childIds.indexOf("allow")
          const denyIdx = node.childIds.indexOf("deny")
          const hasExplicitPair =
            allowIdx >= 0 &&
            denyIdx >= 0 &&
            allowIdx < rendered.length &&
            denyIdx < rendered.length &&
            allowIdx !== denyIdx
          const primaryA = hasExplicitPair ? rendered[allowIdx]! : rendered[0]!
          const primaryB = hasExplicitPair ? rendered[denyIdx]! : rendered[1]!
          const secondary = hasExplicitPair
            ? rendered.filter((_, i) => i !== allowIdx && i !== denyIdx)
            : rendered.slice(2)
          const hr =
            nodes.has("prompt") || nodes.has("recipients")
              ? [{ tag: "hr", margin: "2px 0 0 0" } as LarkCardElement]
              : []
          const secondaryButtons = secondary.map(
            (button) => ({ ...button, size: "small", width: "fill" }) as LarkCardElement
          )
          const useUnifiedForm =
            !inForm &&
            depth === 0 &&
            hasExplicitPair &&
            Boolean(denyNode && typeof denyNode.raw.value === "string")
          if (useUnifiedForm) {
            return [
              ...hr,
              {
                tag: "form",
                name: "tool_approval_form",
                elements: [
                  {
                    tag: "input",
                    name: "denyReason",
                    width: "fill",
                    placeholder: plain("可选：填写拒绝原因或修改建议…"),
                  },
                  {
                    tag: "column_set",
                    flex_mode: "none",
                    horizontal_spacing: "8px",
                    columns: [
                      {
                        tag: "column",
                        width: "weighted",
                        weight: 1,
                        elements: [
                          {
                            ...primaryA!,
                            name: "tool_allow_submit",
                            width: "fill",
                            form_action_type: "submit",
                          },
                        ],
                      },
                      {
                        tag: "column",
                        width: "weighted",
                        weight: 1,
                        elements: [
                          {
                            ...primaryB!,
                            name: "tool_deny_submit",
                            width: "fill",
                            form_action_type: "submit",
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
              ...secondaryButtons,
            ]
          }
          return [
            ...hr,
            {
              tag: "column_set",
              flex_mode: "none",
              horizontal_spacing: "8px",
              columns: [primaryA!, primaryB!].map((button) => ({
                tag: "column",
                width: "weighted",
                weight: 1,
                elements: [{ ...button, width: "fill" }],
              })),
            },
            ...secondaryButtons,
          ]
        }
        // A row of buttons sits at the buttons' own width, left-aligned,
        // rather than stretched into equal columns with gaps between.
        if (rendered.length && rendered.every((element) => element.tag === "button"))
          return [
            ...(isAskUserCard && node.id === "actions"
              ? [{ tag: "hr", margin: "4px 0 0 0" } as LarkCardElement]
              : []),
            larkButtonRow(rendered) as LarkCardElement,
          ]
        return rendered.length
          ? [
              {
                tag: "column_set",
                flex_mode: "flow",
                columns: columns
                  .filter((c) => c.length)
                  .map((elements) => ({ tag: "column", width: "weighted", weight: 1, elements })),
              },
            ]
          : []
      }
      case "Collapsible": {
        const rendered = await children(inForm, depth + 1)
        if (depth >= 4 || containsTag(rendered, ["table", "form"]))
          return [markdown(`**${escapeLarkMarkdown(stringValue(raw.title))}**`), ...rendered]
        return [
          larkCollapsiblePanel({
            title: stringValue(raw.title) || "Details",
            expanded: raw.open === true || raw.defaultOpen === true,
            borderless: true,
            backgroundColor: "grey-50",
            elements: rendered,
          }) as LarkCardElement,
        ]
      }
      case "Table": {
        if (
          Array.isArray(raw.columns) &&
          Array.isArray(raw.rows) &&
          raw.columns.length > 0 &&
          isRecord(raw.columns[0]) &&
          "name" in raw.columns[0] &&
          "label" in raw.columns[0]
        ) {
          const tblTitle = stringValue(raw.title)
          const cols = raw.columns
            .filter(isRecord)
            .slice(0, 6)
            .map((c) => ({
              name: stringValue(c.name),
              display_name: stringValue(c.label) || stringValue(c.name),
              data_type: "text",
              width: "auto",
            }))
            .filter((c) => c.name)
          const tblRows = raw.rows.filter(isRecord).slice(0, 10)
          if (!inForm && tableCount < 5 && cols.length > 0 && tblRows.length > 0) {
            tableCount++
            return [
              ...(tblTitle ? [larkNote(escapeLarkMarkdown(tblTitle)) as LarkCardElement] : []),
              {
                tag: "table",
                page_size: 5,
                row_height: "low",
                header_style: {
                  text_align: "left",
                  text_size: "normal",
                  background_style: "grey",
                  text_color: "grey",
                  bold: true,
                  lines: 1,
                },
                columns: cols,
                rows: tblRows,
              },
            ]
          }
        }
        const columns = Array.isArray(raw.columns) ? raw.columns.filter(isRecord) : []
        const rows = Array.isArray(raw.data) ? raw.data.filter(isRecord) : []
        const title = raw.title
          ? [markdown(`**${escapeLarkMarkdown(stringValue(raw.title))}**`)]
          : []
        // Root-only table placement and five-table/50-column limits are
        // platform constraints. Preserve all values as text outside them.
        if (inForm || tableCount >= 5 || columns.length > 50 || !columns.length)
          return [...title, markdown(JSON.stringify(rows))]
        tableCount++
        return [
          ...title,
          {
            tag: "table",
            page_size: Math.max(1, Math.min(10, Math.floor(Number(raw.pageSize) || 5))),
            columns: columns.map((c) => ({
              name: stringValue(c.key),
              display_name: stringValue(c.header),
              data_type: c.type === "number" ? "number" : "text",
              ...(c.align ? { horizontal_align: c.align } : {}),
            })),
            rows,
          },
        ]
      }
      case "Chart": {
        if (isRecord(raw.chartSpec)) {
          const chartTitle = stringValue(raw.title)
          const h =
            typeof raw.heightPx === "number" && Number.isFinite(raw.heightPx)
              ? Math.max(100, Math.min(280, Math.round(raw.heightPx)))
              : 170
          return [
            ...(chartTitle ? [larkNote(escapeLarkMarkdown(chartTitle)) as LarkCardElement] : []),
            {
              tag: "chart",
              preview: false,
              height: `${h}px`,
              color_theme: "brand",
              chart_spec: raw.chartSpec,
            },
          ]
        }
        const data = Array.isArray(raw.data) ? raw.data.filter(isRecord) : []
        const type = stringValue(raw.chartType)
        if (inForm || !["bar", "line", "area", "pie", "donut", "scatter", "radar"].includes(type))
          return [markdown(JSON.stringify(data))]
        const xKey = stringValue(raw.xKey) || "name"
        const yKeys = Array.isArray(raw.yKeys)
          ? raw.yKeys.filter((v): v is string => typeof v === "string")
          : ["value"]
        const multi = yKeys.length > 1 && !["pie", "donut"].includes(type)
        const values = multi
          ? data.flatMap((d) => yKeys.map((k) => ({ category: d[xKey], series: k, value: d[k] })))
          : data
        const xField = multi ? "category" : xKey
        const yField = multi ? "value" : yKeys[0] || "value"
        return [
          {
            tag: "chart",
            chart_spec: {
              type: type === "donut" ? "pie" : type,
              data: { values },
              ...(["pie", "donut"].includes(type)
                ? {
                    categoryField: xField,
                    valueField: yField,
                    ...(type === "donut" ? { innerRadius: 0.6 } : {}),
                  }
                : type === "radar"
                  ? { categoryField: xField, valueField: yField }
                  : { xField, yField }),
              ...(multi ? { seriesField: "series" } : {}),
              ...(raw.title ? { title: { text: stringValue(raw.title) } } : {}),
              legends: { visible: raw.showLegend !== false },
              ...(Array.isArray(raw.colors) ? { color: raw.colors } : {}),
            },
          },
        ]
      }
      case "Dialog":
      case "Drawer":
      case "Sheet":
        return [
          { tag: "hr" },
          ...(raw.title ? [markdown(`**${escapeLarkMarkdown(stringValue(raw.title))}**`)] : []),
          ...(await children()),
        ]
      case "Column":
      case "List":
      case "ButtonGroup": {
        const rendered = await children()
        if (
          isAskUserCard &&
          node.id === "opts" &&
          rendered.length >= 2 &&
          rendered.length <= 3 &&
          rendered.every((el) => el._auqVisualCard === true)
        ) {
          const cleaned = rendered.map((el) => {
            const copy = { ...el }
            delete copy._auqVisualCard
            return copy
          })
          return [
            {
              tag: "column_set",
              flex_mode: cleaned.length === 2 ? "bisect" : "trisect",
              horizontal_spacing: "8px",
              columns: cleaned.map((cardEl) => ({
                tag: "column",
                width: "weighted",
                weight: 1,
                elements: [cardEl],
              })),
            },
          ]
        }
        for (const el of rendered) delete el._auqVisualCard
        return groupButtons(rendered)
      }
      default:
        return [
          markdown(
            [
              `[${node.component}]`,
              stringValue(raw.title),
              stringValue(raw.label),
              stringValue(raw.text),
              stringValue(raw.value),
            ]
              .filter(Boolean)
              .join(" ")
          ),
          ...(await children()),
        ]
    }
  }
  const renderedElements = await render(input.surface.rootId)
  if (!renderedElements.length && !header)
    return { msg_type: "text", content: JSON.stringify({ text: "[empty]" }) }
  const elements = input.surfaceId.startsWith("personal_disclosure:")
    ? [
        larkCallout(
          "**仅你可见** · 此回复包含个人私密信息，群内其他成员不可见。",
          "neutral",
          LARK_ICON.safe
        ) as LarkCardElement,
        ...renderedElements,
      ]
    : renderedElements
  const baseStyle = surfaceHeaderStyle(input.surfaceId)
  const style =
    isAskUserCard && auqTags.length > 0
      ? { ...baseStyle, tags: auqTags.slice(0, 3) }
      : isToolApprovalCard
        ? {
            ...baseStyle,
            icon: hasToolRecipients ? LARK_ICON.safe : LARK_ICON.approval,
            tags: [{ text: hasToolRecipients ? "外发审查" : "需确认", tone: "warning" as const }],
          }
        : baseStyle
  const card = usesCommandFrame(input.surfaceId)
    ? buildLarkCommandFrame(
        header?.title.content ?? input.surface.title ?? "Cognia",
        elements,
        "info",
        {
          ...(style.icon ? { icon: style.icon } : {}),
          ...(style.tags ? { tags: style.tags } : {}),
        }
      )
    : larkCard({
        ...(header
          ? {
              header: {
                title: header.title.content,
                tone: style.tone,
                icon: style.icon,
                ...(style.tags ? { tags: style.tags } : {}),
              },
            }
          : {}),
        elements,
      })
  return { msg_type: "interactive", content: JSON.stringify(boundGeneratedCard(card)) }
}

/**
 * Consecutive buttons as one compact row. Outside a form only: a form's
 * submit and reset buttons keep their own placement.
 */
function groupButtons(elements: LarkCardElement[]): LarkCardElement[] {
  const out: LarkCardElement[] = []
  let run: LarkCardElement[] = []
  const flush = () => {
    if (run.length > 1) out.push(larkButtonRow(run) as LarkCardElement)
    else out.push(...run)
    run = []
  }
  for (const element of elements) {
    if (element.tag === "button" && !element.form_action_type && !element.name) run.push(element)
    else {
      flush()
      out.push(element)
    }
  }
  flush()
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function containsTag(elements: LarkCardElement[], tags: string[]): boolean {
  return elements.some(
    (e) =>
      tags.includes(e.tag) ||
      (Array.isArray(e.elements) && containsTag(e.elements, tags)) ||
      (Array.isArray(e.columns) && containsTag(e.columns, tags))
  )
}

/** Locally composed cards share one element-ID namespace. */
function uniqueMergedElementIds(elements: Record<string, unknown>[]): Record<string, unknown>[] {
  const reserved = new Set<string>()
  const seen = new Set<string>()
  let next = 0
  const walk = (value: unknown, rename: boolean): unknown => {
    if (Array.isArray(value)) return value.map((child) => walk(child, rename))
    if (!isRecord(value)) return value
    const result = { ...value }
    if (typeof value.tag === "string" && typeof value.element_id === "string") {
      if (!rename) reserved.add(value.element_id)
      else if (seen.has(value.element_id)) {
        let id: string
        do {
          id = `merged_${next++}`
        } while (reserved.has(id))
        result.element_id = id
        reserved.add(id)
      } else seen.add(value.element_id)
    }
    for (const key of ["elements", "columns", "header", "title", "text"]) {
      if (value[key]) result[key] = walk(value[key], rename)
    }
    return result
  }
  walk(elements, false)
  return walk(elements, true) as Record<string, unknown>[]
}

/** Card 2.0 counts text/option nodes too; keep oversized replies readable. */
function boundGeneratedCard(card: Record<string, unknown>): Record<string, unknown> {
  const count = (value: unknown): number => {
    if (Array.isArray(value)) return value.reduce((sum, child) => sum + count(child), 0)
    if (!isRecord(value)) return 0
    return (
      (typeof value.tag === "string" ? 1 : 0) +
      Object.entries(value)
        .filter(
          ([key]) =>
            key !== "behaviors" && key !== "value" && key !== "chart_spec" && key !== "rows"
        )
        .reduce((sum, [, child]) => sum + count(child), 0)
    )
  }
  if (count(card) <= 200 || !isRecord(card.body) || !Array.isArray(card.body.elements)) return card
  const text = (value: unknown): string => {
    if (Array.isArray(value)) return value.map(text).filter(Boolean).join("\n")
    if (!isRecord(value)) return stringValue(value)
    if (value.tag === "table")
      return [text(value.columns), JSON.stringify(value.rows)].filter(Boolean).join("\n")
    if (value.tag === "chart" && isRecord(value.chart_spec))
      return [text(value.chart_spec.title), JSON.stringify(value.chart_spec.data)].join("\n")
    if (value.tag === "hr") return "---"
    return [
      value.content,
      value.text,
      value.title,
      value.header,
      value.label,
      value.display_name,
      value.placeholder,
      value.default_value,
      value.selected_values,
      value.initial_option,
      typeof value.checked === "boolean" ? (value.checked ? "[x]" : "[ ]") : undefined,
      value.options,
      value.elements,
      value.columns,
      value.alt,
    ]
      .map(text)
      .filter(Boolean)
      .join("\n")
  }
  return {
    ...card,
    body: {
      ...card.body,
      elements: [
        {
          tag: "markdown",
          content:
            "卡片超过 200 个元素，交互控件以文本展示。 / This card exceeds 200 elements; controls are shown as text.\n\n" +
            text(card.body.elements),
        },
      ],
    },
  }
}

function stringValue(v: unknown): string {
  if (typeof v === "string") return v
  if (typeof v === "number" || typeof v === "boolean") return String(v)
  return ""
}

/**
 * Async serializer used by the production adapter `send()`. When a
 * segment list contains any `a2ui` segment — or mixes a `markdown`
 * segment with other segments — the whole message collapses into a
 * single Lark Interactive Card (composed from each a2ui surface + the
 * text/markdown/code tail). Otherwise delegates to the sync
 * `segmentsToLarkBody`.
 *
 * The markdown trigger exists because markdown only renders via a card
 * `lark_md` element: the sync multi-segment combiner degrades it to a
 * literal "[markdown]" placeholder inside a text body, so a
 * text+markdown+code answer used to arrive visibly broken.
 *
 * Lark's `/im/v1/messages` accepts one body per call, so combining
 * everything into a single interactive card preserves the assistant's
 * intended layout without an extra round-trip.
 */
export async function segmentsToLarkBodyAsync(
  segments: MessageSegment[],
  ctx: {
    adapterId: string
    /** Conversation key persisted on each callback binding row. */
    conversationKey?: string
  }
): Promise<LarkMessageBody> {
  const single = segments.length === 1 ? segments[0] : undefined
  if (single?.type === "a2ui" && usesCommandFrame(single.surfaceId)) {
    return buildLarkA2UICard({ ...ctx, surfaceId: single.surfaceId, surface: single.content })
  }
  const hasA2UI = segments.some((s) => s.type === "a2ui")
  // A single markdown segment already renders as its own interactive card
  // via `segmentToLarkBody`; only multi-segment markdown needs the combiner.
  const needsMarkdownCard = segments.length > 1 && segments.some((s) => s.type === "markdown")
  const hasNativeCard =
    segments.length > 1 &&
    segments.some((seg) => seg.type === "card" && isLarkCardPayload(seg.card.payload))
  if (!hasA2UI && !needsMarkdownCard && !hasNativeCard) return segmentsToLarkBody(segments)

  // Compose a single interactive card that interleaves text/markdown
  // segments as Card 2.0 markdown elements with each a2ui surface's projected
  // elements. Header taken from the first a2ui surface's `title`.
  const combinedElements: Record<string, unknown>[] = []
  let header: Record<string, unknown> | undefined
  let config: Record<string, unknown> | undefined
  let bodyLayout: Record<string, unknown> = {}

  for (const seg of segments) {
    if (seg.type === "a2ui") {
      const body = await buildLarkA2UICard({
        adapterId: ctx.adapterId,
        surfaceId: seg.surfaceId,
        surface: seg.content,
        conversationKey: ctx.conversationKey,
      })
      if (body.msg_type === "interactive") {
        const parsed = JSON.parse(body.content) as {
          header?: Record<string, unknown>
          body?: { elements?: Record<string, unknown>[] }
        }
        if (!header && parsed.header) header = parsed.header
        if (parsed.body?.elements) combinedElements.push(...parsed.body.elements)
      } else {
        const text = (JSON.parse(body.content) as { text?: string }).text || seg.plainTextMirror
        if (text) combinedElements.push({ tag: "markdown", content: escapeLarkMarkdown(text) })
      }
      continue
    }
    if (seg.type === "card" && isLarkCardPayload(seg.card.payload)) {
      const payload = seg.card.payload
      if (!header && isRecord(payload.header)) header = payload.header
      if (isRecord(payload.config)) {
        const oldStyle = isRecord(config?.style) ? config.style : {}
        const newStyle = isRecord(payload.config.style) ? payload.config.style : {}
        const style: Record<string, unknown> = { ...oldStyle, ...newStyle }
        for (const key of Object.keys(newStyle)) {
          if (isRecord(oldStyle[key]) && isRecord(newStyle[key]))
            style[key] = { ...oldStyle[key], ...newStyle[key] }
        }
        config = { ...config, ...payload.config, ...(Object.keys(style).length ? { style } : {}) }
      }
      if (
        payload.schema === "2.0" &&
        isRecord(payload.body) &&
        Array.isArray(payload.body.elements)
      ) {
        const { elements, ...layout } = payload.body
        bodyLayout = { ...bodyLayout, ...layout }
        combinedElements.push(...elements.filter(isRecord))
      } else {
        // Legacy/custom card dialects cannot be nested in Card 2.0. Keep a
        // readable full payload instead of silently losing the reply.
        combinedElements.push({
          tag: "markdown",
          content: `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``,
        })
      }
      continue
    }
    if (seg.type === "text" || seg.type === "markdown") {
      const text = seg.type === "text" ? seg.text : seg.md
      if (!text) continue
      // Text shows as typed; markdown renders, with only its mentions disarmed.
      combinedElements.push({
        tag: "markdown",
        content: seg.type === "text" ? escapeLarkMarkdown(text) : disarmLarkMentions(text),
      })
      continue
    }
    // Code blocks render as fenced lark_md — the raw code must NOT go
    // through escapeLarkMarkdown (a literal `@` or `\` inside code would
    // otherwise gain escapes).
    if (seg.type === "code") {
      const lang = seg.language ?? ""
      combinedElements.push({
        tag: "markdown",
        content: `\`\`\`${lang}\n${seg.code}\n\`\`\``,
      })
      continue
    }
    // Mentions inside a card use the lark_md at-syntax (`<at id=…></at>`),
    // which differs from the text-message `<at user_id=…>` syntax.
    if (seg.type === "mention") {
      combinedElements.push({
        tag: "markdown",
        content: `<at id=${seg.userId}></at>`,
      })
      continue
    }
    // Image segments whose upload pre-pass already resolved a Lark
    // image_key render as a real `img` element inside the combined card
    // instead of degrading to a `[image]` placeholder.
    if (seg.type === "image" && !seg.url.includes("://")) {
      combinedElements.push({
        tag: "img",
        img_key: seg.url,
        alt: { tag: "plain_text", content: seg.alt || "image" },
      })
      continue
    }
    // Other segments (file / voice / etc.): fall through to a textual
    // placeholder element — Lark cards can't host those media kinds
    // mid-card.
    combinedElements.push({
      tag: "markdown",
      content: `[${seg.type}]`,
    })
  }

  // The five-table limit applies to the combined message, not each surface.
  let tables = 0
  const elements = combinedElements.map((element) => {
    if (element.tag !== "table" || ++tables <= 5) return element
    return { tag: "markdown", content: JSON.stringify(element.rows) }
  })
  const card: Record<string, unknown> = {
    schema: "2.0",
    ...(config ? { config } : {}),
    body: { ...bodyLayout, elements: uniqueMergedElementIds(elements) },
  }
  if (header) card.header = header
  return {
    msg_type: "interactive",
    content: JSON.stringify(boundGeneratedCard(card)),
  }
}

/**
 * Convert a MessageSegment[] to a single LarkMessageBody.
 *
 * For multi-segment payloads we combine them into a single text/post body.
 * Segments that have no Lark representation are silently dropped.
 */
export function segmentsToLarkBody(segments: MessageSegment[]): LarkMessageBody {
  if (segments.length === 1) {
    const body = segmentToLarkBody(segments[0])
    if (body) return body
  }

  // Multi-segment or fallback: combine into a single text message where possible
  const textParts: string[] = []
  for (const seg of segments) {
    const body = segmentToLarkBody(seg)
    if (!body) continue

    if (body.msg_type === "text") {
      const parsed = JSON.parse(body.content) as { text?: string }
      if (parsed.text) textParts.push(parsed.text)
    } else {
      // For non-text types in a multi-segment, fall back to a plain label
      textParts.push(`[${seg.type}]`)
    }
  }

  const combined = textParts.join("\n")
  return {
    msg_type: "text",
    content: JSON.stringify({ text: combined || "[empty]" }),
  }
}
