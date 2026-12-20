/**
 * The closed form of a Lark approval or question card, contributed to
 * `lib/connectors/hitl/approval-card-state.ts` through `./contribution.ts`.
 *
 * Settling edits the original card in-place into an ultra-compact single-row
 * receipt (`width_mode: "compact"`, no colored header banner, zero buttons).
 * This avoids Feishu's permanent grey `"撤回了一条消息"` recall tombstone,
 * works uniformly across P2P / Group / Topic chats, and preserves an auditable
 * record of who settled what and when.
 */
import type { ApprovalCardState } from "@/lib/connectors/hitl/approval-card-state"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import {
  LARK_ICON,
  disarmLarkCardTags,
  escapeLarkCardText,
  larkLocalDateTimePair,
  larkMarkdown,
  type LarkCardTone,
  type LarkIcon,
} from "./card-kit"

/** How each closed state reads: concise status verb, icon, and semantic colour. */
const CLOSED_STATE: Record<
  ApprovalCardState,
  { title: string; icon: LarkIcon; tone: LarkCardTone; iconColor: string }
> = {
  approved: { title: "已批准", icon: LARK_ICON.success, tone: "success", iconColor: "green" },
  denied: { title: "已拒绝", icon: LARK_ICON.close, tone: "warning", iconColor: "orange" },
  expired: { title: "已过期", icon: LARK_ICON.waiting, tone: "warning", iconColor: "orange" },
  processed: { title: "已处理", icon: LARK_ICON.success, tone: "success", iconColor: "green" },
  failed: { title: "处理失败", icon: LARK_ICON.error, tone: "danger", iconColor: "red" },
  answered: { title: "已回答", icon: LARK_ICON.success, tone: "success", iconColor: "green" },
  skipped: { title: "已跳过", icon: LARK_ICON.done, tone: "neutral", iconColor: "grey" },
  cancelled: { title: "已停止", icon: LARK_ICON.stop, tone: "neutral", iconColor: "grey" },
}

export interface LarkClosedApprovalMeta {
  actorName?: string
  closedAtMs?: number
}

function disarmMentions(text: string): string {
  return disarmLarkCardTags(text)
}

export function buildLarkClosedApprovalSegment(
  state: ApprovalCardState,
  detail?: string,
  meta?: LarkClosedApprovalMeta
): MessageSegment {
  const closed = CLOSED_STATE[state]
  const trimmed = detail?.trim()
  const inlineSubject =
    trimmed && trimmed.length <= 48 && !/[\r\n<>`*[\]]/.test(trimmed)
      ? disarmMentions(trimmed)
      : undefined
  const blockDetail = trimmed && !inlineSubject ? disarmMentions(trimmed.slice(0, 500)) : undefined

  const metaParts = [
    meta?.actorName?.trim() ? escapeLarkCardText(meta.actorName.trim()) : undefined,
    meta?.closedAtMs && Number.isFinite(meta.closedAtMs)
      ? larkLocalDateTimePair(meta.closedAtMs)
      : undefined,
  ].filter(Boolean)

  const leftHeadline = inlineSubject
    ? `**${closed.title}** \`${inlineSubject}\``
    : `**${closed.title}**`

  const topRow: Record<string, unknown> = {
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
            tag: "markdown",
            content: leftHeadline,
            text_size: "notation",
            icon: {
              tag: "standard_icon",
              token: closed.icon,
              color: closed.iconColor,
            },
          },
        ],
      },
      ...(metaParts.length > 0
        ? [
            {
              tag: "column",
              width: "auto",
              horizontal_align: "right",
              vertical_align: "center",
              elements: [
                {
                  tag: "markdown",
                  content: `<font color='grey'>${metaParts.join(" · ")}</font>`,
                  text_size: "notation",
                  text_align: "right",
                },
              ],
            },
          ]
        : []),
    ],
  }

  const elements: Record<string, unknown>[] = [topRow]
  if (blockDetail) {
    elements.push(larkMarkdown(blockDetail, { text_size: "notation" }))
  }

  return {
    type: "card",
    card: {
      kind: "lark",
      payload: {
        schema: "2.0",
        config: {
          update_multi: true,
          width_mode: "compact",
          summary: {
            content: inlineSubject ? `${closed.title} · ${inlineSubject}` : closed.title,
          },
        },
        body: {
          padding: "10px 12px 10px 12px",
          vertical_spacing: "4px",
          elements,
        },
      },
    },
  }
}
