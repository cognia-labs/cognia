/**
 * The closed form of a Lark approval or question card, contributed to
 * `lib/connectors/hitl/approval-card-state.ts` through `./contribution.ts`.
 * Settling edits the original card into this one: its buttons go away and a
 * state header says how the request ended.
 */
import type { ApprovalCardState } from "@/lib/connectors/hitl/approval-card-state"
import type { MessageSegment } from "@/types/connectors/segment"
import { buildLarkCommandFrame } from "./command-cards"
import {
  LARK_ICON,
  escapeLarkCardText,
  larkLocalDateTimePair,
  larkMarkdown,
  larkNote,
  type LarkCardTone,
  type LarkIcon,
} from "./card-kit"

/** How each closed state reads: title, icon, colour, and suffix tag. */
const CLOSED_STATE: Record<
  ApprovalCardState,
  { title: string; icon: LarkIcon; tone: LarkCardTone; tag: string }
> = {
  approved: { title: "已批准", icon: LARK_ICON.success, tone: "success", tag: "已确认" },
  denied: { title: "已拒绝", icon: LARK_ICON.close, tone: "warning", tag: "已拒绝" },
  expired: { title: "已过期", icon: LARK_ICON.waiting, tone: "warning", tag: "自动关闭" },
  processed: { title: "已处理", icon: LARK_ICON.success, tone: "success", tag: "已结单" },
  failed: { title: "处理失败", icon: LARK_ICON.error, tone: "danger", tag: "系统错误" },
  answered: { title: "已回答", icon: LARK_ICON.success, tone: "success", tag: "已提交" },
  skipped: { title: "已跳过", icon: LARK_ICON.done, tone: "neutral", tag: "已跳过" },
  cancelled: { title: "已停止", icon: LARK_ICON.stop, tone: "neutral", tag: "已中止" },
}

export interface LarkClosedApprovalMeta {
  actorName?: string
  closedAtMs?: number
}

export function buildLarkClosedApprovalSegment(
  state: ApprovalCardState,
  detail?: string,
  meta?: LarkClosedApprovalMeta
): MessageSegment {
  const closed = CLOSED_STATE[state]
  const trimmed = detail?.trim()
  const noteParts = [
    meta?.actorName?.trim() ? `由 ${escapeLarkCardText(meta.actorName.trim())} 处理` : undefined,
    meta?.closedAtMs && Number.isFinite(meta.closedAtMs)
      ? larkLocalDateTimePair(meta.closedAtMs)
      : undefined,
    "此请求已结束，操作按钮已移除。",
  ].filter(Boolean)
  return {
    type: "card",
    card: {
      kind: "lark",
      payload: buildLarkCommandFrame(
        closed.title,
        [
          // The detail is markdown its producer wrote (the question in bold,
          // the answer quoted); only a mention in it is disarmed.
          ...(trimmed ? [larkMarkdown(trimmed.slice(0, 500).replace(/<at\b/gi, "<\u200Bat"))] : []),
          larkNote(noteParts.join(" · ")),
        ],
        closed.tone,
        { icon: closed.icon, tags: [{ text: closed.tag, tone: closed.tone }] }
      ),
    },
  }
}
