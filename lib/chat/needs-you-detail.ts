/**
 * What a waiting conversation is waiting for, in the words its own request
 * carries: the tool it asks to run, the question it asked, the error it ended
 * in. The sentence around it is the reader's language
 * (`hooks/chat/use-needs-you-lines.ts`); this is only the raw detail.
 */

import { formatToolLine } from "@/lib/chat/run-status"
import type { PendingApproval } from "@cognia/agent-config-types"

/** One line, however the source was wrapped: list rows cut it at their edge. */
const MAX_DETAIL = 160

export function oneLineDetail(text: string | null | undefined): string {
  const line = (text ?? "").replace(/\s+/g, " ").trim()
  return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL - 1)}…` : line
}

/** The live approval's subject: the agent's own title, or the tool and its target. */
export function approvalDetail(
  approvals: readonly Pick<PendingApproval, "status" | "title" | "toolName" | "input">[] | undefined
): string {
  const live = approvals?.find((approval) => approval.status !== "interrupted")
  if (!live) return ""
  return oneLineDetail(live.title) || oneLineDetail(formatToolLine(live.toolName, live.input))
}
