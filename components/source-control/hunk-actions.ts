/**
 * The direct actions on one git hunk — Stage, Unstage, Discard, and handing
 * the change to the chat — as the diff viewer's change navigator and the hunk
 * review list both offer them. One definition, so the two places can never
 * disagree on what an action is called, how it looks, or what it does.
 */

import { CheckIcon, MessageSquarePlusIcon, MinusIcon, Undo2Icon } from "lucide-react"
import type { GitHunk } from "@/types/git"

export interface HunkAction {
  label: string
  icon: "stage" | "unstage" | "discard" | "send"
  onClick: (hunk: GitHunk) => void
}

/** One glyph per hunk action, wherever the action is offered. */
export const HUNK_ACTION_ICON = {
  stage: CheckIcon,
  unstage: MinusIcon,
  discard: Undo2Icon,
  send: MessageSquarePlusIcon,
} as const satisfies Record<HunkAction["icon"], unknown>

/**
 * What a diff surface hands the chat: a file's whole diff, or one change of it
 * with the lines it covers, so the reply can be about those lines.
 */
export interface DiffChatPayload {
  path: string
  diffText: string
  /** The change's lines on the new side, 1-based and inclusive. */
  range?: { startLine: number; endLine: number }
}

/**
 * The new-side lines one hunk covers. A pure deletion covers no new line; it
 * is anchored on the line the removed text sat before.
 */
export function hunkLineRange(hunk: GitHunk): { startLine: number; endLine: number } {
  const startLine = Math.max(1, hunk.newStart)
  return { startLine, endLine: Math.max(startLine, hunk.newStart + hunk.newLines - 1) }
}

/** Hand one change, with its lines, to the chat. */
export function sendHunkToChatAction(
  label: string,
  path: string,
  onSendToChat: (payload: DiffChatPayload) => void
): HunkAction {
  return {
    icon: "send",
    label,
    onClick: (hunk) => onSendToChat({ path, diffText: hunk.patch, range: hunkLineRange(hunk) }),
  }
}
